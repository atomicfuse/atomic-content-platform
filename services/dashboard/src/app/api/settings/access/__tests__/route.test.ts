// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const authMock = vi.fn();
const getApprovedUser = vi.fn();
const listApprovedUsers = vi.fn();
const upsertApprovedUser = vi.fn();
const removeApprovedUser = vi.fn();

vi.mock("@/lib/auth", () => ({ auth: (): Promise<unknown> => authMock() }));
vi.mock("@/lib/db/approved-users", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/approved-users")>();
  return {
    ...real,
    getApprovedUser: (e: string): Promise<unknown> => getApprovedUser(e),
    listApprovedUsers: (): Promise<unknown> => listApprovedUsers(),
    upsertApprovedUser: (...a: unknown[]): Promise<unknown> => upsertApprovedUser(...a),
    removeApprovedUser: (e: string): Promise<unknown> => removeApprovedUser(e),
  };
});

import { GET, POST, DELETE } from "../route";
import { resetAccessState } from "@/lib/access";

const ADMIN = "boss@example.com";
const when = new Date("2026-12-01T10:00:00Z");

function asUser(email: string | null): void {
  authMock.mockResolvedValue(email ? { user: { email } } : null);
}
function post(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/settings/access", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}
function del(email: string): NextRequest {
  return new NextRequest(
    `http://localhost/api/settings/access?email=${encodeURIComponent(email)}`,
    { method: "DELETE" },
  );
}

describe("settings/access route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetAccessState();
    process.env.DASHBOARD_ADMIN_EMAILS = "";
    getApprovedUser.mockImplementation(async (e: string) =>
      e === ADMIN ? { email: ADMIN, role: "admin", added_by: "x", added_at: when } : null,
    );
    listApprovedUsers.mockResolvedValue([
      { email: ADMIN, role: "admin", added_by: "x", added_at: when },
      { email: "friend@gmail.com", role: "viewer", added_by: ADMIN, added_at: when },
    ]);
    asUser(ADMIN);
  });
  afterEach(() => {
    delete process.env.DASHBOARD_ADMIN_EMAILS;
  });

  it("GET without a session is 401", async () => {
    asUser(null);
    expect((await GET()).status).toBe(401);
  });

  it("GET by a non-admin is 403 even though they are an editor", async () => {
    asUser("staff@atomiclabs.io");
    expect((await GET()).status).toBe(403);
  });

  it("GET by an admin returns users with ISO dates and bootstrap admins", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = " Lead@AtomicLabs.io ";
    const res = await GET();
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      users: Array<{ email: string; added_at: string }>;
      bootstrapAdmins: string[];
    };
    expect(json.users).toHaveLength(2);
    expect(json.users[0]!.added_at).toBe(when.toISOString());
    expect(json.bootstrapAdmins).toEqual(["lead@atomiclabs.io"]);
  });

  it("GET still returns the env bootstrap admins when the list read fails", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = "lead@atomiclabs.io";
    asUser("lead@atomiclabs.io");
    listApprovedUsers.mockRejectedValue(new Error("mongo down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ users: [], bootstrapAdmins: ["lead@atomiclabs.io"], listError: true });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("POST normalizes the email and records who added it", async () => {
    const res = await POST(post({ email: "Friend@Gmail.com ", role: "viewer" }));
    expect(res.status).toBe(200);
    expect(upsertApprovedUser).toHaveBeenCalledWith("friend@gmail.com", "viewer", ADMIN);
  });

  it("POST by a non-admin is 403 and writes nothing", async () => {
    asUser("staff@atomiclabs.io");
    expect((await POST(post({ email: "a@b.co", role: "viewer" }))).status).toBe(403);
    expect(upsertApprovedUser).not.toHaveBeenCalled();
  });

  it("POST rejects a bad email", async () => {
    const res = await POST(post({ email: "nope", role: "viewer" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Enter a valid email" });
  });

  it("POST rejects an unknown role", async () => {
    const res = await POST(post({ email: "a@b.co", role: "owner" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Role must be admin, editor, viewer or blocked" });
  });

  it("POST can block a company-domain person", async () => {
    const res = await POST(post({ email: "Staff@AtomicLabs.io", role: "blocked" }));
    expect(res.status).toBe(200);
    expect(upsertApprovedUser).toHaveBeenCalledWith("staff@atomiclabs.io", "blocked", ADMIN);
  });

  it("POST refuses to block a bootstrap admin", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = "lead@atomiclabs.io";
    const res = await POST(post({ email: "lead@atomiclabs.io", role: "blocked" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/bootstrap admin can't be blocked/);
    expect(upsertApprovedUser).not.toHaveBeenCalled();
  });

  it("POST refuses to block yourself", async () => {
    const res = await POST(post({ email: ADMIN, role: "blocked" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "You can't block yourself" });
    expect(upsertApprovedUser).not.toHaveBeenCalled();
  });

  it("DELETE refuses removing yourself", async () => {
    const res = await DELETE(del("Boss@Example.com"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "You can't remove yourself" });
    expect(removeApprovedUser).not.toHaveBeenCalled();
  });

  it("DELETE removes a normal user", async () => {
    const res = await DELETE(del("friend@gmail.com"));
    expect(res.status).toBe(200);
    expect(removeApprovedUser).toHaveBeenCalledWith("friend@gmail.com");
  });

  it("DELETE refuses removing the last admin", async () => {
    // The caller is a bootstrap admin only; the one list admin is the last real admin.
    process.env.DASHBOARD_ADMIN_EMAILS = "";
    asUser("lead@atomiclabs.io");
    getApprovedUser.mockImplementation(async (e: string) =>
      e === "lead@atomiclabs.io"
        ? { email: e, role: "admin", added_by: "x", added_at: when }
        : null,
    );
    listApprovedUsers.mockResolvedValue([
      { email: "lead@atomiclabs.io", role: "admin", added_by: "x", added_at: when },
      { email: ADMIN, role: "admin", added_by: "x", added_at: when },
    ]);
    // Removing ADMIN leaves lead: allowed.
    expect((await DELETE(del(ADMIN))).status).toBe(200);
    // Now only lead is a list admin; a different admin cannot exist to remove it,
    // so simulate a list where the only admin is the target.
    listApprovedUsers.mockResolvedValue([
      { email: ADMIN, role: "admin", added_by: "x", added_at: when },
    ]);
    const res = await DELETE(del(ADMIN));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "There must be at least one admin" });
  });

  it("POST refuses downgrading the last admin", async () => {
    listApprovedUsers.mockResolvedValue([
      { email: ADMIN, role: "admin", added_by: "x", added_at: when },
    ]);
    const res = await POST(post({ email: ADMIN, role: "editor" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "There must be at least one admin" });
    expect(upsertApprovedUser).not.toHaveBeenCalled();
  });

  it("a bootstrap admin counts, so downgrading the only list admin is fine", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = "lead@atomiclabs.io";
    listApprovedUsers.mockResolvedValue([
      { email: ADMIN, role: "admin", added_by: "x", added_at: when },
    ]);
    const res = await POST(post({ email: ADMIN, role: "editor" }));
    expect(res.status).toBe(200);
  });
});
