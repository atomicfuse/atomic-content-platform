// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const authMock = vi.fn();
const resolveAccess = vi.fn();
const revokeAllTokensFor = vi.fn();

vi.mock("@/lib/auth", () => ({ auth: (): Promise<unknown> => authMock() }));
vi.mock("@/lib/access", () => ({
  resolveAccess: (e: string): Promise<unknown> => resolveAccess(e),
  normalizeEmail: (e: string): string => e.trim().toLowerCase(),
}));
vi.mock("@/lib/mcp/tokens", () => ({
  revokeAllTokensFor: (e: string): Promise<unknown> => revokeAllTokensFor(e),
}));

import { DELETE } from "../all/route";

const ADMIN = "boss@example.com";

function asUser(email: string | null, role: "admin" | "editor" | "viewer" | null = "admin"): void {
  authMock.mockResolvedValue(email ? { user: { email } } : null);
  resolveAccess.mockResolvedValue(role ? { allowed: true, role, source: "list" } : { allowed: false, role: null, source: "none" });
}
function del(email: string | null): NextRequest {
  const q = email === null ? "" : `?email=${encodeURIComponent(email)}`;
  return new NextRequest(`http://localhost/api/settings/mcp-tokens/all${q}`, { method: "DELETE" });
}

describe("DELETE /api/settings/mcp-tokens/all", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.resetAllMocks();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    asUser(ADMIN);
    revokeAllTokensFor.mockResolvedValue(3);
  });
  afterEach(() => warn.mockRestore());

  it("401 with no session", async () => {
    asUser(null);
    expect((await DELETE(del("friend@gmail.com"))).status).toBe(401);
    expect(revokeAllTokensFor).not.toHaveBeenCalled();
  });

  it("403 for an editor or viewer", async () => {
    asUser("staff@atomiclabs.io", "editor");
    expect((await DELETE(del("friend@gmail.com"))).status).toBe(403);
    asUser("friend@gmail.com", "viewer");
    expect((await DELETE(del("friend@gmail.com"))).status).toBe(403);
    expect(revokeAllTokensFor).not.toHaveBeenCalled();
  });

  it("400 for a missing or bad email", async () => {
    expect((await DELETE(del(null))).status).toBe(400);
    expect((await DELETE(del("nope"))).status).toBe(400);
    expect(revokeAllTokensFor).not.toHaveBeenCalled();
  });

  it("an admin revokes every token for the normalized email", async () => {
    const res = await DELETE(del(" Friend@Gmail.com "));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: 3 });
    expect(revokeAllTokensFor).toHaveBeenCalledWith("friend@gmail.com");
  });
});
