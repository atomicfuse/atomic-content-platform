import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ApprovedUser } from "../db/approved-users";

const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: (...a: unknown[]) => authMock(...a) }));

const mockGetApprovedUser = vi.fn();
vi.mock("../db/approved-users", async () => {
  const actual = await vi.importActual<typeof import("../db/approved-users")>(
    "../db/approved-users",
  );
  return { ...actual, getApprovedUser: (...a: unknown[]) => mockGetApprovedUser(...a) };
});

const pausedMock = vi.fn();
vi.mock("../db/auth-gate-events", () => ({
  isGatePaused: (...a: unknown[]) => pausedMock(...a),
}));

import { requireRole, resetAccessState } from "../access";

function session(email: string): { user: { email: string }; expires: string } {
  return { user: { email }, expires: "2099-01-01T00:00:00.000Z" };
}

function viewerRow(): ApprovedUser {
  return {
    email: "friend@gmail.com",
    role: "viewer",
    added_by: "lead@atomiclabs.io",
    added_at: new Date(),
  };
}

describe("requireRole", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAccessState();
    delete process.env.DASHBOARD_ADMIN_EMAILS;
    delete process.env.AUTH_GATE_MODE;
    mockGetApprovedUser.mockResolvedValue(null);
    pausedMock.mockResolvedValue(false);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env.AUTH_GATE_MODE;
  });

  it("enforce + editor session resolves with the email and role", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(session("staff@atomiclabs.io"));
    await expect(requireRole("editor")).resolves.toEqual({
      email: "staff@atomiclabs.io",
      role: "editor",
    });
  });

  it("enforce + viewer session with min editor rejects Not allowed", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(session("friend@gmail.com"));
    mockGetApprovedUser.mockResolvedValue(viewerRow());
    await expect(requireRole("editor")).rejects.toThrow("Not allowed");
  });

  it("enforce + viewer session with min viewer resolves", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(session("friend@gmail.com"));
    mockGetApprovedUser.mockResolvedValue(viewerRow());
    await expect(requireRole("viewer")).resolves.toEqual({
      email: "friend@gmail.com",
      role: "viewer",
    });
  });

  it("enforce + signed-in but unapproved email rejects Not allowed", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(session("boss@example.com"));
    await expect(requireRole("viewer")).rejects.toThrow("Not allowed");
  });

  it("enforce + no session rejects Not signed in", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(null);
    await expect(requireRole("viewer")).rejects.toThrow("Not signed in");
  });

  it("enforce + session without an email rejects Not signed in", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue({ user: {}, expires: "2099-01-01T00:00:00.000Z" });
    await expect(requireRole("viewer")).rejects.toThrow("Not signed in");
  });

  it("log mode + no session resolves without reading the session", async () => {
    process.env.AUTH_GATE_MODE = "log";
    authMock.mockResolvedValue(null);
    await expect(requireRole("admin")).resolves.toEqual({
      email: "gate-not-enforced",
      role: "admin",
    });
    expect(authMock).not.toHaveBeenCalled();
  });

  it("unset mode (defaults to log) + no session resolves", async () => {
    authMock.mockResolvedValue(null);
    await expect(requireRole("editor")).resolves.toEqual({
      email: "gate-not-enforced",
      role: "admin",
    });
    expect(authMock).not.toHaveBeenCalled();
  });

  it("off mode + no session resolves", async () => {
    process.env.AUTH_GATE_MODE = "off";
    authMock.mockResolvedValue(null);
    await expect(requireRole("editor")).resolves.toEqual({
      email: "gate-not-enforced",
      role: "admin",
    });
  });

  // Login Safety 3: while paused, enforce behaves like log.
  it("enforce + paused + no session resolves like log mode", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(null);
    pausedMock.mockResolvedValue(true);
    await expect(requireRole("editor")).resolves.toEqual({
      email: "gate-not-enforced",
      role: "admin",
    });
  });

  it("enforce + paused + allowed session still returns the real identity", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(session("staff@atomiclabs.io"));
    pausedMock.mockResolvedValue(true);
    await expect(requireRole("editor")).resolves.toEqual({
      email: "staff@atomiclabs.io",
      role: "editor",
    });
    expect(pausedMock).not.toHaveBeenCalled();
  });

  // Login Safety 1: a gate error never locks people out.
  it("enforce + auth() throwing fails open and logs an auth-gate error", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockRejectedValue(new Error("bad cookie"));
    await expect(requireRole("editor")).resolves.toEqual({
      email: "gate-not-enforced",
      role: "admin",
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("[auth-gate] error ACTION requireRole bad cookie"),
    );
  });
});
