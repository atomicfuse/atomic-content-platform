import { getApprovedUser, normalizeEmail } from "./db/approved-users";
import type { Role, ListRole, ApprovedUser } from "./db/approved-users";
import { gateMode } from "./auth-gate";
import { isGatePaused } from "./db/auth-gate-events";
import { TimeoutError, withTimeout } from "./with-timeout";

// Types and normalizeEmail live in db/approved-users.ts (access.ts imports
// from it, so defining them there avoids a circular import).
export type { Role, ListRole, ApprovedUser };
export { normalizeEmail };

export type AccessSource = "list" | "domain" | "bootstrap" | "none";

export interface AccessResult {
  allowed: boolean;
  role: Role | null;
  source: AccessSource;
}

const COMPANY_DOMAIN_SUFFIX = "@atomiclabs.io";
const ERROR_LOG_INTERVAL_MS = 60_000;
const RANK: Record<Role, number> = { viewer: 1, editor: 2, admin: 3 };

const STORE_BACKOFF_MS = 30_000;
/** A timeout (e.g. a cold connect) retries sooner than a real error. */
const STORE_TIMEOUT_BACKOFF_MS = 5_000;
/** A stalled store must not hold up the request; past this it counts as an error. */
const STORE_TIMEOUT_MS = 1_500;
const VALID_ROLES: readonly string[] = ["admin", "editor", "viewer"];

let lastErrorLogAt = 0;
let storeDownUntil = 0;

function logThrottled(message: string, detail: unknown): void {
  const now = Date.now();
  if (now - lastErrorLogAt >= ERROR_LOG_INTERVAL_MS) {
    lastErrorLogAt = now;
    console.error(message, detail);
  }
}

/** Forget the outage backoff and log throttle (tests). */
export function resetAccessState(): void {
  storeDownUntil = 0;
  lastErrorLogAt = 0;
}

function bootstrapAdmins(): Set<string> {
  const raw = process.env.DASHBOARD_ADMIN_EMAILS ?? "";
  return new Set(
    raw
      .split(",")
      .map((e) => normalizeEmail(e))
      .filter((e) => e.length > 0),
  );
}

/**
 * True when `role` is at least as powerful as `min` (admin > editor > viewer).
 * Anything else (`blocked`, a bad value from storage) is never enough.
 */
export function roleAtLeast(role: Role, min: Role): boolean {
  const ranks: Readonly<Record<string, number | undefined>> = RANK;
  const have = ranks[role];
  const need = ranks[min];
  return have !== undefined && need !== undefined && have >= need;
}

/**
 * Decide whether an email may use the dashboard, and as what role.
 * Order: bootstrap env, approved-users list, company domain, none. A list row
 * with role `blocked` denies (source "list") before the domain rule; a
 * bootstrap admin can't be blocked because the env check comes first.
 * A store error never throws; it falls through to the domain rule. A lookup
 * slower than 1500 ms counts as a store error, with a 5 s backoff (30 s for
 * a real error).
 */
export async function resolveAccess(
  email: string | null | undefined,
): Promise<AccessResult> {
  if (!email) return { allowed: false, role: null, source: "none" };
  const normalized = normalizeEmail(email);
  if (!normalized) return { allowed: false, role: null, source: "none" };

  if (bootstrapAdmins().has(normalized)) {
    return { allowed: true, role: "admin", source: "bootstrap" };
  }

  if (Date.now() >= storeDownUntil) {
    try {
      const row = await withTimeout(
        getApprovedUser(normalized),
        STORE_TIMEOUT_MS,
        "approved-users lookup",
      );
      if (row) {
        if (row.role === "blocked") {
          return { allowed: false, role: null, source: "list" };
        }
        if (VALID_ROLES.includes(row.role)) {
          return { allowed: true, role: row.role, source: "list" };
        }
        logThrottled("[access] approved user has invalid role", row.role);
      }
    } catch (err) {
      storeDownUntil =
        Date.now() + (err instanceof TimeoutError ? STORE_TIMEOUT_BACKOFF_MS : STORE_BACKOFF_MS);
      logThrottled("[access] approved-users lookup failed", err);
    }
  }

  if (normalized.endsWith(COMPANY_DOMAIN_SUFFIX)) {
    return { allowed: true, role: "editor", source: "domain" };
  }
  return { allowed: false, role: null, source: "none" };
}

export interface Caller {
  email: string;
  role: Role;
}

/** What `requireRole` returns when the gate isn't enforcing (off, log, paused or errored). */
const NOT_ENFORCED: Caller = { email: "gate-not-enforced", role: "admin" };

/**
 * Check the signed-in caller of a server action. Throws `Not signed in` or
 * `Not allowed`; resolves with the caller's email and role.
 *
 * Only `AUTH_GATE_MODE=enforce` checks anything; `off` and `log` (the
 * default) resolve at once without reading the session. Login Safety: while
 * the lock is paused, enforce behaves like log, and an error reading the
 * session allows the call and logs `[auth-gate] error ACTION requireRole …`.
 *
 * Reads the browser session, so only call it from server actions. Server code
 * with no browser session (API routes, MCP tools, other lib code) calls the
 * plain `src/lib` functions the actions wrap instead.
 */
export async function requireRole(min: Role): Promise<Caller> {
  if (gateMode(process.env.AUTH_GATE_MODE) !== "enforce") return NOT_ENFORCED;

  let email: string | null = null;
  let role: Role | null = null;
  try {
    // Imported on use: keeps next-auth out of every action's module graph
    // (and out of a cycle, since auth.ts imports this module).
    const { auth } = await import("./auth");
    const session = await auth();
    email = session?.user?.email ? normalizeEmail(session.user.email) : null;
    if (email) role = (await resolveAccess(email)).role;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[auth-gate] error ACTION requireRole ${message}`);
    return NOT_ENFORCED;
  }

  if (email && role && roleAtLeast(role, min)) return { email, role };
  if (await isGatePaused()) return NOT_ENFORCED;
  if (!email) throw new Error("Not signed in");
  throw new Error("Not allowed");
}
