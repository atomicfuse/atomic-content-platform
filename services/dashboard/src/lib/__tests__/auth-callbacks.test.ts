import { beforeEach, describe, expect, it, vi } from "vitest";

const { getApprovedUser, recordGateEvent } = vi.hoisted(() => ({
  getApprovedUser: vi.fn(),
  recordGateEvent: vi.fn(),
}));

vi.mock("../db/approved-users", () => ({
  getApprovedUser,
  normalizeEmail: (e: string): string => e.trim().toLowerCase(),
}));
vi.mock("@/lib/db/auth-gate-events", () => ({ recordGateEvent }));
vi.mock("next-auth", () => ({
  default: (): Record<string, unknown> => ({
    handlers: {},
    auth: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
  }),
}));
vi.mock("next-auth/providers/google", () => ({ default: (): Record<string, unknown> => ({}) }));

import { authConfig } from "../auth";
import { resetAccessState } from "../access";

type Cb = (arg: Record<string, unknown>) => unknown;
const cbs = authConfig.callbacks as unknown as Record<"signIn" | "jwt" | "session", Cb>;

beforeEach(() => {
  vi.clearAllMocks();
  resetAccessState();
  delete process.env.DASHBOARD_ADMIN_EMAILS;
  getApprovedUser.mockResolvedValue(null);
});

describe("signIn callback", () => {
  it("allows a listed email and records signed_in", async () => {
    getApprovedUser.mockResolvedValue({ email: "friend@gmail.com", role: "viewer" });
    expect(await cbs.signIn({ profile: { email: "Friend@gmail.com ", email_verified: true } })).toBe(true);
    expect(recordGateEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "signed_in", who: "friend@gmail.com", path: "/auth/signin" }),
    );
  });

  it("denies an unlisted email and records denied_signin with reason not-approved", async () => {
    expect(await cbs.signIn({ profile: { email: "friend@gmail.com", email_verified: true } })).toBe(false);
    expect(recordGateEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "denied_signin", who: "friend@gmail.com", reason: "not-approved" }),
    );
  });

  it("allows company staff from the atomiclabs.io Workspace", async () => {
    expect(
      await cbs.signIn({
        profile: { email: "staff@atomiclabs.io", email_verified: true, hd: "atomiclabs.io" },
      }),
    ).toBe(true);
  });

  it("denies a missing email", async () => {
    expect(await cbs.signIn({ profile: {} })).toBe(false);
  });

  it("never throws when recording fails", async () => {
    recordGateEvent.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(
      await cbs.signIn({
        profile: { email: "staff@atomiclabs.io", email_verified: true, hd: "atomiclabs.io" },
      }),
    ).toBe(true);
  });

  describe("Google account checks", () => {
    it("denies an unverified email and records denied_signin with reason email-unverified", async () => {
      getApprovedUser.mockResolvedValue({ email: "friend@gmail.com", role: "editor" });
      expect(
        await cbs.signIn({ profile: { email: "friend@gmail.com", email_verified: false } }),
      ).toBe(false);
      expect(recordGateEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "denied_signin",
          who: "friend@gmail.com",
          reason: "email-unverified",
        }),
      );
    });

    it("denies when email_verified is missing", async () => {
      getApprovedUser.mockResolvedValue({ email: "friend@gmail.com", role: "editor" });
      expect(await cbs.signIn({ profile: { email: "friend@gmail.com" } })).toBe(false);
    });

    it("denies a non-boolean email_verified", async () => {
      expect(
        await cbs.signIn({
          profile: { email: "staff@atomiclabs.io", email_verified: "true", hd: "atomiclabs.io" },
        }),
      ).toBe(false);
    });

    it("an @atomiclabs.io email with a wrong or missing hd is only logged, not denied", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(
          await cbs.signIn({ profile: { email: "staff@atomiclabs.io", email_verified: true } }),
        ).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenLastCalledWith("[auth] hd mismatch", { hd: null });
        expect(
          await cbs.signIn({
            profile: { email: "staff@atomiclabs.io", email_verified: true, hd: "gmail.com" },
          }),
        ).toBe(true);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenLastCalledWith("[auth] hd mismatch", { hd: "gmail.com" });
        expect(recordGateEvent).toHaveBeenCalledWith(
          expect.objectContaining({ kind: "signed_in", who: "staff@atomiclabs.io" }),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("no hd warning for the right hd or an outside email", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await cbs.signIn({
          profile: { email: "staff@atomiclabs.io", email_verified: true, hd: "atomiclabs.io" },
        });
        await cbs.signIn({ profile: { email: "friend@gmail.com", email_verified: true } });
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("a signed_in event carries no reason", async () => {
      await cbs.signIn({
        profile: { email: "staff@atomiclabs.io", email_verified: true, hd: "atomiclabs.io" },
      });
      const event = recordGateEvent.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(event).not.toHaveProperty("reason");
    });

    it("still allows an approved outside account, which has no hd", async () => {
      getApprovedUser.mockResolvedValue({ email: "friend@gmail.com", role: "viewer" });
      expect(
        await cbs.signIn({ profile: { email: "friend@gmail.com", email_verified: true } }),
      ).toBe(true);
    });
  });
});

describe("jwt callback", () => {
  it("sets role at sign-in", async () => {
    const token = (await cbs.jwt({ token: {}, user: { email: "staff@atomiclabs.io" } })) as {
      role?: string;
    };
    expect(token.role).toBe("editor");
  });

  it("does not look anything up without a user", async () => {
    const token = await cbs.jwt({ token: { role: "viewer" } });
    expect(token).toEqual({ role: "viewer" });
    expect(getApprovedUser).not.toHaveBeenCalled();
  });
});

describe("session callback", () => {
  it("copies token.role to session.user.role", () => {
    const session = cbs.session({
      session: { user: { email: "a@b.c" } },
      token: { role: "admin" },
    }) as { user: { role: string } };
    expect(session.user.role).toBe("admin");
  });

  it("uses null when the token has no role", () => {
    const session = cbs.session({ session: { user: {} }, token: {} }) as { user: { role: unknown } };
    expect(session.user.role).toBeNull();
  });
});
