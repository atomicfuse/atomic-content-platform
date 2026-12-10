// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const authMock = vi.fn();
const getApprovedUser = vi.fn();
const listGateEvents = vi.fn();
const readGatePauseState = vi.fn();
const setGatePaused = vi.fn();

vi.mock("@/lib/auth", () => ({ auth: (): Promise<unknown> => authMock() }));
vi.mock("@/lib/db/approved-users", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db/approved-users")>();
  return { ...real, getApprovedUser: (e: string): Promise<unknown> => getApprovedUser(e) };
});
vi.mock("@/lib/db/auth-gate-events", () => ({
  listGateEvents: (p: unknown): Promise<unknown> => listGateEvents(p),
  readGatePauseState: (): Promise<unknown> => readGatePauseState(),
  setGatePaused: (...a: unknown[]): Promise<void> => setGatePaused(...a),
}));

import { GET, POST } from "../route";
import { resetAccessState } from "@/lib/access";

const ADMIN = "boss@example.com";

function row(who: string, kind: string, path: string, count: number, ago: number): unknown {
  const at = new Date(Date.now() - ago * 3_600_000);
  return { who, kind, path, method: "GET", ua: "x", day: "d", count, first_seen: at, last_seen: at };
}
/** Make the listGateEvents mock honour `kinds` and `sinceDays`, like Mongo. */
function byKinds(rows: unknown[]): void {
  listGateEvents.mockImplementation(async (p: { sinceDays: number; kinds?: string[] }) => {
    const since = Date.now() - p.sinceDays * 24 * 3_600_000;
    return rows.filter((r) => {
      const { kind, last_seen } = r as { kind: string; last_seen: Date };
      return (!p.kinds || p.kinds.includes(kind)) && last_seen.getTime() >= since;
    });
  });
}
function post(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/settings/access/gate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("settings/access/gate route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetAccessState();
    process.env.AUTH_GATE_MODE = "log";
    getApprovedUser.mockImplementation(async (e: string) =>
      e === ADMIN ? { email: ADMIN, role: "admin", added_by: "x", added_at: new Date() } : null,
    );
    authMock.mockResolvedValue({ user: { email: ADMIN } });
    readGatePauseState.mockResolvedValue({ paused: false });
  });
  afterEach(() => {
    delete process.env.AUTH_GATE_MODE;
  });

  it("GET by a non-admin is 403", async () => {
    authMock.mockResolvedValue({ user: { email: "staff@atomiclabs.io" } });
    expect((await GET()).status).toBe(403);
  });

  it("GET groups by who and flags signed-in and approved", async () => {
    byKinds([
      row("friend@gmail.com", "would-block", "/sites", 3, 1),
      row("friend@gmail.com", "would-block", "/api/x", 2, 2),
      row("friend@gmail.com", "signed_in", "/api/auth/callback/google", 1, 5),
      row("anon", "would-block", "/api/sites/list", 4, 1),
      row("old@gmail.com", "would-block", "/sites", 1, 24 * 5),
      row("staff@atomiclabs.io", "signed_in", "/api/auth/callback/google", 1, 24 * 10),
    ]);
    const res = await GET();
    const json = (await res.json()) as {
      mode: string;
      paused: boolean;
      events: Array<{
        who: string;
        signedIn: boolean;
        approved: boolean;
        count: number;
        paths: unknown[];
      }>;
    };
    expect(json.mode).toBe("log");
    expect(json.paused).toBe(false);
    const byWho = Object.fromEntries(json.events.map((e) => [e.who, e]));
    expect(byWho["friend@gmail.com"]).toMatchObject({
      signedIn: true,
      approved: false,
      count: 6,
    });
    expect(byWho["friend@gmail.com"]!.paths).toHaveLength(3);
    expect(byWho["anon"]).toMatchObject({ signedIn: false, approved: false });
    expect(byWho["old@gmail.com"]).toBeUndefined(); // outside the 3-day window
    expect(byWho["staff@atomiclabs.io"]).toMatchObject({ signedIn: true, approved: true });
  });

  it("GET flags a refused sign-in as not approved so the page can offer Approve", async () => {
    byKinds([row("friend@gmail.com", "denied_signin", "/auth/signin", 1, 1)]);
    const json = (await (await GET()).json()) as {
      events: Array<{ who: string; signedIn: boolean; approved: boolean; paths: Array<{ kind: string }> }>;
    };
    expect(json.events).toHaveLength(1);
    expect(json.events[0]).toMatchObject({ who: "friend@gmail.com", signedIn: false, approved: false });
    expect(json.events[0]!.paths[0]!.kind).toBe("denied_signin");
  });

  it("GET asks for sign-ins and block rows separately, so bot noise can't crowd out sign-ins", async () => {
    // A store that honours `kinds`, like Mongo does.
    const all = [
      ...Array.from({ length: 50 }, (_, i) => row(`bot${i}`, "would-block", "/api/x", 1, 1)),
      row("staff@atomiclabs.io", "signed_in", "/auth/signin", 1, 24 * 10),
    ];
    listGateEvents.mockImplementation(async (p: { kinds?: string[] }) =>
      all.filter((r) => !p.kinds || p.kinds.includes((r as { kind: string }).kind)),
    );
    const json = (await (await GET()).json()) as {
      events: Array<{ who: string; signedIn: boolean; count: number }>;
    };
    expect(listGateEvents).toHaveBeenCalledWith({
      sinceDays: 30,
      kinds: ["signed_in", "denied_signin"],
    });
    expect(listGateEvents).toHaveBeenCalledWith({
      sinceDays: 3,
      kinds: ["would-block", "blocked"],
    });
    const staff = json.events.find((e) => e.who === "staff@atomiclabs.io");
    expect(staff).toMatchObject({ signedIn: true, count: 1 });
    expect(json.events).toHaveLength(51);
  });

  it("GET passes a viewer-write reason through to the path", async () => {
    listGateEvents.mockImplementation(async (p: { kinds?: string[] }) =>
      p.kinds?.includes("would-block")
        ? [{ ...(row("friend@gmail.com", "would-block", "/api/sites/save", 2, 1) as object), method: "POST", reason: "viewer-write" }]
        : [],
    );
    const json = (await (await GET()).json()) as {
      events: Array<{ who: string; paths: Array<{ reason?: string }> }>;
    };
    expect(json.events[0]!.paths[0]!.reason).toBe("viewer-write");
  });

  it("GET passes a refused sign-in's reason through", async () => {
    byKinds([
      { ...(row("friend@gmail.com", "denied_signin", "/auth/signin", 1, 1) as object), reason: "email-unverified" },
    ]);
    const json = (await (await GET()).json()) as {
      events: Array<{ paths: Array<{ reason?: string }> }>;
    };
    expect(json.events[0]!.paths[0]!.reason).toBe("email-unverified");
  });

  it("POST pauses and records the admin", async () => {
    const res = await POST(post({ paused: true }));
    expect(res.status).toBe(200);
    expect(setGatePaused).toHaveBeenCalledWith(true, ADMIN);
  });

  it("POST by a non-admin is 403", async () => {
    authMock.mockResolvedValue({ user: { email: "staff@atomiclabs.io" } });
    expect((await POST(post({ paused: true }))).status).toBe(403);
    expect(setGatePaused).not.toHaveBeenCalled();
  });

  it("POST rejects a non-boolean", async () => {
    expect((await POST(post({ paused: "yes" }))).status).toBe(400);
  });

  it("GET reports paused: true when the switch is on", async () => {
    byKinds([]);
    readGatePauseState.mockResolvedValue({ paused: true });
    const json = (await (await GET()).json()) as { paused: unknown };
    expect(json.paused).toBe(true);
  });

  it("GET reports paused: null (unknown), not false, when the lookup failed", async () => {
    byKinds([]);
    readGatePauseState.mockResolvedValue({ paused: null });
    const res = await GET();
    expect(res.status).toBe(200);
    const json = (await res.json()) as { paused: unknown };
    expect(json.paused).toBeNull();
  });

  it("POST answers 503 with a clear message when the database didn't take the write", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setGatePaused.mockRejectedValue(new Error("Server selection timed out"));
    const res = await POST(post({ paused: false }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "Couldn't save. The database didn't answer, so the lock is unchanged. Try again.",
    });
    errorSpy.mockRestore();
  });
});
