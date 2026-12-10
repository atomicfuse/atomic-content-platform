import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getMcpDb } from "./collections";
import { MCP_COLLECTIONS } from "./collections";

export type TokenKind = "at" | "rt" | "pat" | "cf";

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 30 * 24 * 3600 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
/** Personal tokens expire 90 days after creation. */
export const PERSONAL_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  expires_in: 3600;
}

export interface McpClient {
  client_id: string;
  redirect_uris: string[];
  client_name: string;
}

export interface AuthCodeData {
  clientId: string;
  email: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
}

/** sha256 hex of a raw token. Only hashes are ever stored. */
export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function newToken(kind: TokenKind): string {
  return `atl_${kind}_${randomBytes(32).toString("base64url")}`;
}

export async function registerClient(meta: {
  client_name: string;
  redirect_uris: string[];
}): Promise<{ client_id: string }> {
  const db = await getMcpDb();
  const client_id = randomUUID();
  await db.collection(MCP_COLLECTIONS.clients).insertOne({
    client_id,
    client_name: meta.client_name,
    redirect_uris: meta.redirect_uris,
    created_at: new Date(),
  });
  return { client_id };
}

export async function getClient(clientId: string): Promise<McpClient | null> {
  const db = await getMcpDb();
  const doc = await db.collection(MCP_COLLECTIONS.clients).findOne({ client_id: clientId });
  if (!doc) return null;
  return {
    client_id: doc.client_id as string,
    redirect_uris: doc.redirect_uris as string[],
    client_name: doc.client_name as string,
  };
}

export async function createAuthCode(p: AuthCodeData): Promise<string> {
  const db = await getMcpDb();
  const code = randomBytes(32).toString("base64url");
  await db.collection(MCP_COLLECTIONS.authCodes).insertOne({
    code_hash: hashToken(code),
    client_id: p.clientId,
    email: p.email,
    redirect_uri: p.redirectUri,
    code_challenge: p.codeChallenge,
    scope: p.scope,
    expires_at: new Date(Date.now() + AUTH_CODE_TTL_MS),
  });
  return code;
}

/** Single use: atomic find-and-delete, so a replay finds nothing. */
export async function consumeAuthCode(code: string): Promise<AuthCodeData | null> {
  const db = await getMcpDb();
  const doc = await db
    .collection(MCP_COLLECTIONS.authCodes)
    .findOneAndDelete({ code_hash: hashToken(code) });
  if (!doc) return null;
  if ((doc.expires_at as Date).getTime() <= Date.now()) return null;
  return {
    clientId: doc.client_id as string,
    email: doc.email as string,
    redirectUri: doc.redirect_uri as string,
    codeChallenge: doc.code_challenge as string,
    scope: doc.scope as string,
  };
}

export async function issueTokenPair(email: string, clientId: string): Promise<TokenPair> {
  const db = await getMcpDb();
  const access_token = newToken("at");
  const refresh_token = newToken("rt");
  const now = Date.now();
  await db.collection(MCP_COLLECTIONS.tokens).insertMany([
    {
      id: randomUUID(),
      token_hash: hashToken(access_token),
      kind: "at",
      email,
      client_id: clientId,
      created_at: new Date(now),
      last_used_at: null,
      expires_at: new Date(now + ACCESS_TTL_S * 1000),
    },
    {
      id: randomUUID(),
      token_hash: hashToken(refresh_token),
      kind: "rt",
      email,
      client_id: clientId,
      created_at: new Date(now),
      last_used_at: null,
      expires_at: new Date(now + REFRESH_TTL_MS),
    },
  ]);
  return { access_token, refresh_token, expires_in: 3600 };
}

/** Rotation: the old refresh token is atomically deleted, then a new pair is issued. */
export async function rotateRefreshToken(raw: string, clientId: string): Promise<TokenPair | null> {
  const db = await getMcpDb();
  const doc = await db
    .collection(MCP_COLLECTIONS.tokens)
    .findOneAndDelete({ token_hash: hashToken(raw), kind: "rt", client_id: clientId });
  if (!doc) return null;
  if ((doc.expires_at as Date).getTime() <= Date.now()) return null;
  return issueTokenPair(doc.email as string, clientId);
}

export async function createPersonalToken(
  email: string,
  label: string,
): Promise<{ token: string; id: string }> {
  const db = await getMcpDb();
  const token = newToken("pat");
  const id = randomUUID();
  const now = Date.now();
  await db.collection(MCP_COLLECTIONS.tokens).insertOne({
    id,
    token_hash: hashToken(token),
    kind: "pat",
    email,
    label,
    created_at: new Date(now),
    last_used_at: null,
    // The TTL index removes it from Mongo once this passes.
    expires_at: new Date(now + PERSONAL_TOKEN_TTL_MS),
  });
  return { token, id };
}

export async function listPersonalTokens(
  email: string,
): Promise<
  Array<{ id: string; label: string; created_at: Date; last_used_at: Date | null; expires_at: Date }>
> {
  const db = await getMcpDb();
  const docs = await db
    .collection(MCP_COLLECTIONS.tokens)
    .find({ email, kind: "pat" })
    .sort({ created_at: -1 })
    .toArray();
  return docs.map((d) => ({
    id: d.id as string,
    label: d.label as string,
    created_at: d.created_at as Date,
    last_used_at: (d.last_used_at as Date | null) ?? null,
    expires_at: personalTokenExpiry(d),
  }));
}

/**
 * When a personal token stops working: its `expires_at`, or 90 days after
 * `created_at` for a token made before expiry existed.
 */
function personalTokenExpiry(doc: Record<string, unknown>): Date {
  const exp = doc.expires_at;
  if (exp instanceof Date) return exp;
  const created = doc.created_at instanceof Date ? doc.created_at.getTime() : 0;
  return new Date(created + PERSONAL_TOKEN_TTL_MS);
}

/** Revoke one of the person's own tokens, by id or by the raw token. */
export async function revokeToken(idOrRaw: string, email: string): Promise<void> {
  const db = await getMcpDb();
  const col = db.collection(MCP_COLLECTIONS.tokens);
  await col.deleteOne({ id: idOrRaw, email });
  await col.deleteOne({ token_hash: hashToken(idOrRaw), email });
}

/**
 * Offboarding: revoke every MCP token an email holds (personal, access and
 * refresh) plus any unused sign-in codes, so nothing can mint new tokens.
 * Returns how many tokens were removed.
 */
export async function revokeAllTokensFor(email: string): Promise<number> {
  const key = email.trim().toLowerCase();
  if (!key) return 0;
  const db = await getMcpDb();
  const { deletedCount } = await db.collection(MCP_COLLECTIONS.tokens).deleteMany({ email: key });
  await db.collection(MCP_COLLECTIONS.authCodes).deleteMany({ email: key });
  return deletedCount ?? 0;
}

/**
 * RFC 7009 revocation by a raw OAuth access or refresh token (never a
 * personal token). Scoped to `clientId` when the client sends one.
 * Unknown tokens are a no-op.
 */
export async function revokeOAuthToken(raw: string, clientId: string | null): Promise<void> {
  const kind = raw.startsWith("atl_at_") ? "at" : raw.startsWith("atl_rt_") ? "rt" : null;
  if (!kind) return;
  const db = await getMcpDb();
  await db.collection(MCP_COLLECTIONS.tokens).deleteOne({
    token_hash: hashToken(raw),
    kind,
    ...(clientId ? { client_id: clientId } : {}),
  });
}

export async function verifyBearer(
  raw: string,
): Promise<{ email: string; kind: "at" | "pat" } | null> {
  const kind = raw.startsWith("atl_at_") ? "at" : raw.startsWith("atl_pat_") ? "pat" : null;
  if (!kind) return null;
  const db = await getMcpDb();
  const col = db.collection(MCP_COLLECTIONS.tokens);
  const token_hash = hashToken(raw);
  const doc = await col.findOne({ token_hash, kind });
  if (!doc) return null;
  // Personal tokens: 90 days, also for one stored before expiry was set.
  const exp = kind === "pat" ? personalTokenExpiry(doc) : (doc.expires_at as Date | undefined);
  if (exp && exp.getTime() <= Date.now()) return null;
  await col.updateOne({ token_hash }, { $set: { last_used_at: new Date() } });
  return { email: doc.email as string, kind };
}
