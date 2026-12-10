import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ApprovedUser } from "../db/approved-users.js";

const mockGetApprovedUser = vi.fn();
vi.mock("../db/approved-users.js", async () => {
  const actual = await vi.importActual<typeof import("../db/approved-users.js")>(
    "../db/approved-users.js",
  );
  return { ...actual, getApprovedUser: (...a: unknown[]) => mockGetApprovedUser(...a) };
});

import { resolveAccess, roleAtLeast, resetAccessState } from "../access.js";
import type { Role } from "../access.js";
import { runGate } from "../auth-gate.js";

function row(role: ApprovedUser["role"]): ApprovedUser {
  return { email: "x", role, added_by: "lead@atomiclabs.io", added_at: new Date() };
}

describe("resolveAccess", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    resetAccessState();
    delete process.env.DASHBOARD_ADMIN_EMAILS;
    mockGetApprovedUser.mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.DASHBOARD_ADMIN_EMAILS;
  });

  it("allows company domain as editor", async () => {
    expect(await resolveAccess("staff@atomiclabs.io")).toEqual({
      allowed: true, role: "editor", source: "domain",
    });
  });

  it("normalizes case and whitespace", async () => {
    expect(await resolveAccess(" Staff@AtomicLabs.IO ")).toEqual({
      allowed: true, role: "editor", source: "domain",
    });
  });

  it("uses the list role for outside emails", async () => {
    mockGetApprovedUser.mockResolvedValueOnce(row("viewer"));
    expect(await resolveAccess("friend@gmail.com")).toEqual({
      allowed: true, role: "viewer", source: "list",
    });
  });

  it("list row beats the domain rule", async () => {
    mockGetApprovedUser.mockResolvedValueOnce(row("admin"));
    const r = await resolveAccess("lead@atomiclabs.io");
    expect(r.role).toBe("admin");
    expect(r.source).toBe("list");
  });

  it("rejects look-alike domains", async () => {
    expect((await resolveAccess("x@atomiclabs.io.evil.com")).allowed).toBe(false);
    expect(await resolveAccess("x@atomiclabs.io.evil.com")).toEqual({
      allowed: false, role: null, source: "none",
    });
    expect((await resolveAccess("x@evilatomiclabs.io")).allowed).toBe(false);
  });

  it("rejects missing email", async () => {
    expect(await resolveAccess(undefined)).toEqual({ allowed: false, role: null, source: "none" });
    expect((await resolveAccess(null)).allowed).toBe(false);
  });

  it("bootstrap env gives admin, read per call", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = "owner@atomiclabs.io, Boss@example.com";
    expect(await resolveAccess("boss@example.com")).toEqual({
      allowed: true, role: "admin", source: "bootstrap",
    });
  });

  it("survives a store error", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockGetApprovedUser.mockRejectedValue(new Error("mongo down"));
    expect(await resolveAccess("staff@atomiclabs.io")).toEqual({
      allowed: true, role: "editor", source: "domain",
    });
    expect((await resolveAccess("friend@gmail.com")).allowed).toBe(false);
    spy.mockRestore();
  });

  it("still admits a bootstrap admin while the store rejects", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = "boss@example.com";
    mockGetApprovedUser.mockRejectedValue(new Error("mongo down"));
    expect(await resolveAccess("boss@example.com")).toEqual({
      allowed: true, role: "admin", source: "bootstrap",
    });
  });

  it("skips the store for 30 s after an error, then retries", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockGetApprovedUser.mockRejectedValue(new Error("mongo down"));
    await resolveAccess("friend@gmail.com");
    expect(mockGetApprovedUser).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(29_000);
    expect((await resolveAccess("staff@atomiclabs.io")).source).toBe("domain");
    expect(mockGetApprovedUser).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await resolveAccess("staff@atomiclabs.io");
    expect(mockGetApprovedUser).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  describe("a stalled store", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("times out after 1500 ms and falls through to the domain rule", async () => {
      vi.useFakeTimers();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetApprovedUser.mockReturnValue(new Promise(() => {})); // never settles
      let settled = false;
      const pending = resolveAccess("staff@atomiclabs.io").then((r) => {
        settled = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(1_499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ allowed: true, role: "editor", source: "domain" });
      expect(spy).toHaveBeenCalledWith(
        "[access] approved-users lookup failed",
        expect.objectContaining({ message: expect.stringContaining("timed out") }),
      );
      spy.mockRestore();
    });

    it("a timed-out outside email is denied, and the 30 s backoff starts", async () => {
      vi.useFakeTimers();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetApprovedUser.mockReturnValue(new Promise(() => {}));
      const pending = resolveAccess("friend@gmail.com");
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await pending).allowed).toBe(false);
      expect(mockGetApprovedUser).toHaveBeenCalledTimes(1);
      // Inside the backoff the store isn't asked, so no request waits again.
      expect((await resolveAccess("staff@atomiclabs.io")).source).toBe("domain");
      expect(mockGetApprovedUser).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it("a timeout backs off 5 s, not 30 s", async () => {
      vi.useFakeTimers();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetApprovedUser.mockReturnValueOnce(new Promise(() => {}));
      const pending = resolveAccess("friend@gmail.com");
      await vi.advanceTimersByTimeAsync(1_500);
      await pending;
      mockGetApprovedUser.mockResolvedValue(row("viewer"));
      vi.advanceTimersByTime(4_900);
      expect((await resolveAccess("friend@gmail.com")).allowed).toBe(false); // still backing off
      expect(mockGetApprovedUser).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(200);
      expect((await resolveAccess("friend@gmail.com")).role).toBe("viewer");
      expect(mockGetApprovedUser).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    });

    it("a real error still backs off 30 s", async () => {
      vi.useFakeTimers();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetApprovedUser.mockRejectedValueOnce(new Error("mongo down"));
      await resolveAccess("friend@gmail.com");
      mockGetApprovedUser.mockResolvedValue(row("viewer"));
      vi.advanceTimersByTime(5_100);
      expect((await resolveAccess("friend@gmail.com")).allowed).toBe(false);
      expect(mockGetApprovedUser).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(25_000);
      expect((await resolveAccess("friend@gmail.com")).role).toBe("viewer");
      expect(mockGetApprovedUser).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    });

    it("leaves no timer behind when the store answers in time", async () => {
      vi.useFakeTimers();
      mockGetApprovedUser.mockResolvedValue(row("viewer"));
      expect((await resolveAccess("friend@gmail.com")).role).toBe("viewer");
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("treats an invalid stored role as no row", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockGetApprovedUser.mockResolvedValue({ ...row("viewer"), role: "Admin" });
    expect((await resolveAccess("friend@gmail.com")).allowed).toBe(false);
    expect(await resolveAccess("staff@atomiclabs.io")).toEqual({
      allowed: true, role: "editor", source: "domain",
    });
    spy.mockRestore();
  });
});

describe("roleAtLeast", () => {
  it("orders admin > editor > viewer", () => {
    expect(roleAtLeast("editor", "viewer")).toBe(true);
    expect(roleAtLeast("viewer", "editor")).toBe(false);
    expect(roleAtLeast("admin", "admin")).toBe(true);
    expect(roleAtLeast("editor", "admin")).toBe(false);
  });

  it("never treats blocked (or any unknown value) as a role", () => {
    for (const min of ["viewer", "editor", "admin"] as const) {
      expect(roleAtLeast("blocked" as Role, min)).toBe(false);
      expect(roleAtLeast("owner" as Role, min)).toBe(false);
    }
    expect(roleAtLeast("admin", "blocked" as Role)).toBe(false);
  });
});

describe("the blocked role", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAccessState();
    delete process.env.DASHBOARD_ADMIN_EMAILS;
    mockGetApprovedUser.mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.DASHBOARD_ADMIN_EMAILS;
  });

  it("denies a blocked @atomiclabs.io person, before the domain rule", async () => {
    mockGetApprovedUser.mockResolvedValue(row("blocked"));
    expect(await resolveAccess("staff@atomiclabs.io")).toEqual({
      allowed: false, role: null, source: "list",
    });
  });

  it("denies a blocked outside email", async () => {
    mockGetApprovedUser.mockResolvedValue(row("blocked"));
    expect(await resolveAccess("friend@gmail.com")).toEqual({
      allowed: false, role: null, source: "list",
    });
  });

  it("a bootstrap admin with a blocked row stays admin (the env check comes first)", async () => {
    process.env.DASHBOARD_ADMIN_EMAILS = "boss@example.com";
    mockGetApprovedUser.mockResolvedValue(row("blocked"));
    expect(await resolveAccess("boss@example.com")).toEqual({
      allowed: true, role: "admin", source: "bootstrap",
    });
  });

  it("the gate (enforce) denies a blocked person: API 401, page to sign-in", async () => {
    mockGetApprovedUser.mockResolvedValue(row("blocked"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const deps = {
      resolveAccess,
      serviceTokens: new Map<string, string>(),
      isPaused: async (): Promise<boolean> => false,
      recordEvent: vi.fn(),
    };
    const base = { ua: "test", bearer: null, email: "staff@atomiclabs.io", mode: "enforce" as const };
    expect((await runGate({ ...base, pathname: "/api/sites", method: "GET" }, deps)).action).toBe("block-401");
    expect((await runGate({ ...base, pathname: "/sites", method: "GET" }, deps)).action).toBe("redirect-signin");
    warn.mockRestore();
  });
});
