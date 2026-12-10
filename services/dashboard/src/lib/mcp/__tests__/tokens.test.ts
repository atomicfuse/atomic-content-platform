import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

import {
  hashToken, newToken, registerClient, getClient, createAuthCode, consumeAuthCode,
  issueTokenPair, rotateRefreshToken, createPersonalToken, listPersonalTokens,
  revokeToken, verifyBearer, revokeAllTokensFor,
} from "../tokens";
import { ensureMcpIndexesOnce, resetMcpIndexesForTests } from "../collections";

const DAY = 24 * 3600 * 1000;
const P = { clientId: "c1", email: "staff@atomiclabs.io", redirectUri: "https://x.example/cb", codeChallenge: "ch", scope: "mcp" };

describe("tokens", () => {
  beforeEach(() => {
    fake.cols.clear();
    resetMcpIndexesForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("token formats and hashing", () => {
    expect(newToken("at")).toMatch(/^atl_at_[A-Za-z0-9_-]{43}$/);
    expect(newToken("rt")).toMatch(/^atl_rt_/);
    expect(newToken("pat")).toMatch(/^atl_pat_/);
    expect(newToken("cf")).toMatch(/^atl_cf_/);
    expect(hashToken("a")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("registers and fetches a client", async () => {
    const { client_id } = await registerClient({ client_name: "Claude", redirect_uris: ["https://x.example/cb"] });
    expect(await getClient(client_id)).toEqual({ client_id, client_name: "Claude", redirect_uris: ["https://x.example/cb"] });
    expect(await getClient("nope")).toBeNull();
  });

  it("consumeAuthCode is single use and stores only a hash", async () => {
    const code = await createAuthCode(P);
    expect(JSON.stringify(fake.cols.get("mcp_auth_codes")!.docs)).not.toContain(code);
    expect(await consumeAuthCode(code)).toEqual(P);
    expect(await consumeAuthCode(code)).toBeNull();
  });

  it("an expired auth code returns null", async () => {
    vi.useFakeTimers();
    const code = await createAuthCode(P);
    vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
    expect(await consumeAuthCode(code)).toBeNull();
  });

  it("rotateRefreshToken invalidates the old token, rejects reuse and wrong client", async () => {
    const pair = await issueTokenPair("staff@atomiclabs.io", "c1");
    expect(pair.expires_in).toBe(3600);
    expect(await rotateRefreshToken(pair.refresh_token, "other")).toBeNull();
    const next = await rotateRefreshToken(pair.refresh_token, "c1");
    expect(next).not.toBeNull();
    expect(next!.refresh_token).not.toBe(pair.refresh_token);
    expect(await rotateRefreshToken(pair.refresh_token, "c1")).toBeNull();
    expect(await rotateRefreshToken(next!.refresh_token, "c1")).not.toBeNull();
  });

  it("an expired refresh token returns null", async () => {
    vi.useFakeTimers();
    const pair = await issueTokenPair("staff@atomiclabs.io", "c1");
    vi.advanceTimersByTime(31 * 24 * 3600 * 1000);
    expect(await rotateRefreshToken(pair.refresh_token, "c1")).toBeNull();
  });

  it("verifyBearer accepts access tokens, expires them, rejects refresh tokens, stores hashes only", async () => {
    vi.useFakeTimers();
    const pair = await issueTokenPair("staff@atomiclabs.io", "c1");
    const stored = JSON.stringify(fake.cols.get("mcp_tokens")!.docs);
    expect(stored).not.toContain(pair.access_token);
    expect(stored).not.toContain(pair.refresh_token);
    expect(await verifyBearer(pair.access_token)).toEqual({ email: "staff@atomiclabs.io", kind: "at" });
    expect(await verifyBearer(pair.refresh_token)).toBeNull();
    expect(await verifyBearer("garbage")).toBeNull();
    vi.advanceTimersByTime(3600 * 1000 + 1000);
    expect(await verifyBearer(pair.access_token)).toBeNull();
  });

  it("personal tokens: last_used_at updated, listed with expiry, revoked", async () => {
    vi.useFakeTimers();
    const { token, id } = await createPersonalToken("staff@atomiclabs.io", "laptop");
    const doc = fake.cols.get("mcp_tokens")!.docs[0]!;
    expect(JSON.stringify(doc)).not.toContain(token);
    vi.advanceTimersByTime(89 * DAY);
    expect(await verifyBearer(token)).toEqual({ email: "staff@atomiclabs.io", kind: "pat" });
    const list = await listPersonalTokens("staff@atomiclabs.io");
    expect(list).toHaveLength(1);
    expect(list[0]!.label).toBe("laptop");
    expect(list[0]!.last_used_at).toBeInstanceOf(Date);
    expect(list[0]!.expires_at.getTime() - list[0]!.created_at.getTime()).toBe(90 * DAY);
    expect(await listPersonalTokens("friend@gmail.com")).toEqual([]);

    await revokeToken(id, "friend@gmail.com"); // someone else's: no effect
    expect(await verifyBearer(token)).not.toBeNull();
    await revokeToken(id, "staff@atomiclabs.io");
    expect(await verifyBearer(token)).toBeNull();
  });

  it("personal tokens expire 90 days after creation", async () => {
    vi.useFakeTimers();
    const { token } = await createPersonalToken("staff@atomiclabs.io", "laptop");
    const doc = fake.cols.get("mcp_tokens")!.docs[0]!;
    expect((doc.expires_at as Date).getTime() - (doc.created_at as Date).getTime()).toBe(90 * DAY);
    vi.advanceTimersByTime(90 * DAY - 1000);
    expect(await verifyBearer(token)).not.toBeNull();
    vi.advanceTimersByTime(2000);
    expect(await verifyBearer(token)).toBeNull();
  });

  it("a personal token stored without expires_at still expires 90 days after created_at", async () => {
    vi.useFakeTimers();
    const { token } = await createPersonalToken("staff@atomiclabs.io", "old");
    const doc = fake.cols.get("mcp_tokens")!.docs[0]!;
    delete doc.expires_at;
    vi.advanceTimersByTime(91 * DAY);
    expect(await verifyBearer(token)).toBeNull();
    const [listed] = await listPersonalTokens("staff@atomiclabs.io");
    expect(listed!.expires_at.getTime()).toBe((doc.created_at as Date).getTime() + 90 * DAY);
  });

  it("revokeAllTokensFor removes every personal, access and refresh token for that email only", async () => {
    const mine = await createPersonalToken("friend@gmail.com", "a");
    const mine2 = await createPersonalToken("friend@gmail.com", "b");
    const pair = await issueTokenPair("friend@gmail.com", "c1");
    const code = await createAuthCode({ ...P, email: "friend@gmail.com" });
    const other = await createPersonalToken("staff@atomiclabs.io", "keep");
    const otherPair = await issueTokenPair("staff@atomiclabs.io", "c1");

    expect(await revokeAllTokensFor(" Friend@Gmail.com ")).toBe(4);
    expect(await verifyBearer(mine.token)).toBeNull();
    expect(await verifyBearer(mine2.token)).toBeNull();
    expect(await verifyBearer(pair.access_token)).toBeNull();
    expect(await rotateRefreshToken(pair.refresh_token, "c1")).toBeNull();
    expect(await consumeAuthCode(code)).toBeNull();

    expect(await verifyBearer(other.token)).not.toBeNull();
    expect(await verifyBearer(otherPair.access_token)).not.toBeNull();
    expect(await revokeAllTokensFor("")).toBe(0);
  });

  it("revokeToken also accepts the raw token", async () => {
    const { token } = await createPersonalToken("staff@atomiclabs.io", "x");
    await revokeToken(token, "staff@atomiclabs.io");
    expect(await verifyBearer(token)).toBeNull();
  });

  it("creates indexes only once per process, lazily before the first write", async () => {
    await registerClient({ client_name: "a", redirect_uris: [] });
    await registerClient({ client_name: "b", redirect_uris: [] });
    await createAuthCode(P);
    const idx = fake.cols.get("mcp_auth_codes")!.indexes;
    expect(idx.filter((i) => "code_hash" in i.spec)).toHaveLength(1);
    expect(fake.cols.get("mcp_clients")!.indexes).toHaveLength(1);
    const ttl = fake.cols.get("mcp_tokens")!.indexes.find((i) => "expires_at" in i.spec);
    expect(ttl?.opts).toEqual({ expireAfterSeconds: 0 });
    const auditTtl = fake.cols.get("mcp_audit")!.indexes.find((i) => i.opts?.expireAfterSeconds !== undefined);
    expect(auditTtl).toEqual({ spec: { at: 1 }, opts: { expireAfterSeconds: 180 * 24 * 3600 } });
    // direct re-call is memoized
    await ensureMcpIndexesOnce(fake.db as never);
    expect(fake.cols.get("mcp_clients")!.indexes).toHaveLength(1);
  });
});
