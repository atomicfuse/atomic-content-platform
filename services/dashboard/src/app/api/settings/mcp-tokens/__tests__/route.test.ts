// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const authMock = vi.fn();
const createPersonalToken = vi.fn();
const listPersonalTokens = vi.fn();
const revokeToken = vi.fn();
const listAudit = vi.fn();
const resolveAccess = vi.fn();

vi.mock("@/lib/auth", () => ({ auth: (): Promise<unknown> => authMock() }));
vi.mock("@/lib/access", () => ({
  resolveAccess: (e: string): Promise<unknown> => resolveAccess(e),
}));
vi.mock("@/lib/mcp/tokens", () => ({
  createPersonalToken: (...a: unknown[]): Promise<unknown> => createPersonalToken(...a),
  listPersonalTokens: (...a: unknown[]): Promise<unknown> => listPersonalTokens(...a),
  revokeToken: (...a: unknown[]): Promise<unknown> => revokeToken(...a),
}));
vi.mock("@/lib/mcp/audit", () => ({
  listAudit: (...a: unknown[]): Promise<unknown> => listAudit(...a),
}));

import { GET, POST, DELETE } from "../route";
import { GET as ACTIVITY } from "../../mcp-activity/route";

const ME = "staff@atomiclabs.io";
const when = new Date("2026-12-01T10:00:00Z");

function asUser(email: string | null): void {
  authMock.mockResolvedValue(email ? { user: { email } } : null);
}
function post(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/settings/mcp-tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
function del(id: string): NextRequest {
  return new NextRequest(`http://localhost/api/settings/mcp-tokens?id=${id}`, { method: "DELETE" });
}

describe("settings/mcp-tokens route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    asUser(ME);
  });

  it("401 with no session", async () => {
    asUser(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(post({ label: "x" }))).status).toBe(401);
  });

  it("POST returns an atl_pat_ token, once", async () => {
    createPersonalToken.mockResolvedValue({ token: "atl_pat_abc", id: "id1" });
    const res = await POST(post({ label: "laptop" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; id: string };
    expect(body.token.startsWith("atl_pat_")).toBe(true);
    expect(createPersonalToken).toHaveBeenCalledWith(ME, "laptop");
  });

  it("POST rejects an empty label", async () => {
    expect((await POST(post({ label: "  " }))).status).toBe(400);
  });

  it("GET returns each token's expiry", async () => {
    const expires = new Date("2027-03-01T10:00:00Z");
    listPersonalTokens.mockResolvedValue([
      { id: "id1", label: "laptop", created_at: when, last_used_at: null, expires_at: expires },
    ]);
    const body = (await (await GET()).json()) as { tokens: Array<{ expires_at: string }> };
    expect(body.tokens[0]!.expires_at).toBe(expires.toISOString());
  });

  it("GET never returns raw tokens", async () => {
    listPersonalTokens.mockResolvedValue([
      { id: "id1", label: "laptop", created_at: when, last_used_at: null },
    ]);
    const res = await GET();
    const text = await res.text();
    expect(text).not.toContain("atl_pat_");
    expect(text).not.toContain("token_hash");
    expect(listPersonalTokens).toHaveBeenCalledWith(ME);
  });

  it("DELETE of another person's token id is 404", async () => {
    listPersonalTokens.mockResolvedValue([
      { id: "mine", label: "laptop", created_at: when, last_used_at: null },
    ]);
    const res = await DELETE(del("theirs"));
    expect(res.status).toBe(404);
    expect(revokeToken).not.toHaveBeenCalled();
  });

  it("DELETE of own token revokes it", async () => {
    listPersonalTokens.mockResolvedValue([
      { id: "mine", label: "laptop", created_at: when, last_used_at: null },
    ]);
    const res = await DELETE(del("mine"));
    expect(res.status).toBe(200);
    expect(revokeToken).toHaveBeenCalledWith("mine", ME);
  });
});

describe("settings/mcp-activity route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    asUser(ME);
  });

  it("403 for a non-admin", async () => {
    resolveAccess.mockResolvedValue({ allowed: true, role: "editor" });
    expect((await ACTIVITY()).status).toBe(403);
    expect(listAudit).not.toHaveBeenCalled();
  });

  it("401 with no session", async () => {
    asUser(null);
    expect((await ACTIVITY()).status).toBe(401);
  });

  it("admin gets the last 100 rows without inputs", async () => {
    resolveAccess.mockResolvedValue({ allowed: true, role: "admin" });
    listAudit.mockResolvedValue([
      { email: ME, tool: "list_sites", input: { secret: 1 }, ok: true, ms: 5, at: when },
    ]);
    const res = await ACTIVITY();
    expect(res.status).toBe(200);
    expect(listAudit).toHaveBeenCalledWith({ limit: 100 });
    const body = (await res.json()) as { rows: Array<Record<string, unknown>> };
    expect(body.rows[0]).toMatchObject({ email: ME, tool: "list_sites", ok: true });
    expect(body.rows[0]).not.toHaveProperty("input");
  });
});
