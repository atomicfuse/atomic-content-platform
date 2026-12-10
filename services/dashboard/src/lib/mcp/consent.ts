/**
 * CSRF nonces for the OAuth consent page. Each nonce is bound to the
 * signed-in email and to a hash of the exact authorize parameters, lives
 * 10 minutes and is single use. Only the sha256 of the nonce is stored.
 */
import { createHash, randomBytes } from "node:crypto";
import { getMcpDb, MCP_COLLECTIONS } from "./collections";
import { hashToken } from "./tokens";

const CONSENT_TTL_MS = 10 * 60 * 1000;

/** sha256 hex of the authorize parameters, sorted so order doesn't matter. */
export function authorizeParamsHash(params: URLSearchParams): string {
  const entries = [...params.entries()].sort(([ak, av], [bk, bv]) =>
    ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1,
  );
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export async function createConsentNonce(email: string, paramsHash: string): Promise<string> {
  const db = await getMcpDb();
  const nonce = randomBytes(32).toString("base64url");
  await db.collection(MCP_COLLECTIONS.consents).insertOne({
    nonce_hash: hashToken(nonce),
    email,
    params_hash: paramsHash,
    expires_at: new Date(Date.now() + CONSENT_TTL_MS),
  });
  return nonce;
}

/**
 * Atomically take the nonce (so it can never be used twice, even by a
 * failed attempt), then check it belongs to this person and these exact
 * parameters and hasn't expired.
 */
export async function consumeConsentNonce(
  nonce: string,
  email: string,
  paramsHash: string,
): Promise<boolean> {
  const db = await getMcpDb();
  const doc = await db
    .collection(MCP_COLLECTIONS.consents)
    .findOneAndDelete({ nonce_hash: hashToken(nonce) });
  if (!doc) return false;
  if ((doc.expires_at as Date).getTime() <= Date.now()) return false;
  return doc.email === email && doc.params_hash === paramsHash;
}
