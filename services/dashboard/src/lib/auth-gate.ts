/**
 * The dashboard login gate's decision logic. Pure: no `next` imports and no
 * Mongo access of its own; `middleware.ts` gathers the inputs and passes the
 * real dependencies in. Login Safety (Phase 0 plan) binds everything here:
 * nothing blocks in `off` or `log`, the pause switch turns `enforce` into
 * `log`, and any error allows the request.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { resolveAccess, Role } from "./access";
import type { GateEvent, GateReason } from "./db/auth-gate-events";

export type GateMode = "off" | "log" | "enforce";

export type GateAction =
  | "allow"
  | "log-allow"
  | "block-401"
  | "block-403"
  | "redirect-signin";

export interface GateInput {
  pathname: string;
  method: string;
  ua: string;
  bearer: string | null;
  email: string | null;
  mode: GateMode;
  /**
   * A router prefetch (`next-router-prefetch: 1` or `purpose: prefetch`).
   * Decided as usual, but never recorded in the report: prefetches are
   * noise, and the real navigation that follows is recorded.
   */
  prefetch?: boolean;
}

export interface GateDeps {
  resolveAccess: typeof resolveAccess;
  /** token → service name, from `parseServiceTokens`. */
  serviceTokens: Map<string, string>;
  isPaused: () => Promise<boolean>;
  /** Fire-and-forget; must not block the request. */
  recordEvent: (e: GateEvent) => void;
}

export interface GateResult {
  action: GateAction;
  who: string;
}

const UA_LOG_CHARS = 60;

/** Read `AUTH_GATE_MODE`. Unset or unknown → `"log"` (never blocks). */
export function gateMode(raw: string | undefined): GateMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "off" || v === "enforce") return v;
  return "log";
}

function matchesPrefix(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

/** Paths that are never gated. */
export function isPublicPath(pathname: string, method: string): boolean {
  // OPTIONS on any path is public: CORS preflights never carry cookies, so
  // gating them would only break `/api/subscribe` from the sites. It is safe
  // because OPTIONS runs no app code: `api/subscribe` is the only route that
  // exports an OPTIONS handler, other API routes get Next's automatic empty
  // 204 (an `Allow` header, no body), and pages answer 400.
  if (method.toUpperCase() === "OPTIONS") return true;
  if (matchesPrefix(pathname, "/api/auth")) return true;
  if (matchesPrefix(pathname, "/auth")) return true;
  if (pathname === "/health") return true;
  if (matchesPrefix(pathname, "/api/subscribe")) return true;
  if (pathname === "/api/agent/image-callback") return true;
  if (pathname === "/api/cache/invalidate") return true;
  // Next internals: static chunks, the image optimizer, dev HMR.
  if (matchesPrefix(pathname, "/_next")) return true;
  if (pathname === "/favicon.ico") return true;
  if (pathname === "/icon.svg") return true; // app icon (src/app/icon.svg)
  // MCP + OAuth for Claude connectors. These carry their own bearer / PKCE
  // checks and are called by Claude's servers, which have no dashboard
  // cookie. `/api/mcp/oauth/authorize` stays gated: a person signs in there.
  if (matchesPrefix(pathname, "/.well-known")) return true;
  if (pathname === "/api/mcp") return true;
  if (pathname === "/api/mcp/oauth/register") return true;
  if (pathname === "/api/mcp/oauth/token") return true;
  if (pathname === "/api/mcp/oauth/revoke") return true;
  return false;
}

/**
 * The MCP OAuth authorize endpoint lives under /api but is opened in a
 * browser, so a signed-out person is sent to sign-in (and back), not a 401.
 * A signed-in but denied person is let through: the route itself sends
 * `error=access_denied` back to Claude (see `runGate`).
 */
const OAUTH_AUTHORIZE_PATH = "/api/mcp/oauth/authorize";

function isApiPath(pathname: string): boolean {
  return matchesPrefix(pathname, "/api") && pathname !== OAUTH_AUTHORIZE_PATH;
}

const READ_METHODS: readonly string[] = ["GET", "HEAD", "OPTIONS"];

/**
 * API writes a viewer may still make because they only touch the caller's own
 * things: creating and revoking their own personal MCP tokens (`POST` and
 * `DELETE ?id=` on exactly this path). `/api/settings/mcp-tokens/all` is
 * admin-only and stays gated.
 */
const VIEWER_OWN_WRITE_PATHS: readonly string[] = ["/api/settings/mcp-tokens"];

/**
 * A viewer is "look only": a write (anything but GET/HEAD/OPTIONS) to a gated
 * API path needs at least editor. Page paths are left to the server actions'
 * own `requireRole` checks.
 */
function isViewerWrite(pathname: string, method: string, role: Role | null | undefined): boolean {
  return (
    role === "viewer" &&
    isApiPath(pathname) &&
    !VIEWER_OWN_WRITE_PATHS.includes(pathname) &&
    !READ_METHODS.includes(method.toUpperCase())
  );
}

/**
 * What the gate does for one request, given whether the caller is allowed
 * and, when allowed, their role (service tokens count as editor).
 */
export function decideGate(input: {
  pathname: string;
  method: string;
  allowed: boolean;
  role?: Role | null;
  mode: GateMode;
}): { action: GateAction; reason?: GateReason } {
  if (isPublicPath(input.pathname, input.method)) return { action: "allow" };
  if (input.allowed) {
    if (input.mode !== "off" && isViewerWrite(input.pathname, input.method, input.role)) {
      return {
        action: input.mode === "log" ? "log-allow" : "block-403",
        reason: "viewer-write",
      };
    }
    return { action: "allow" };
  }
  if (input.mode === "off") return { action: "allow" };
  if (input.mode === "log") return { action: "log-allow" };
  return { action: isApiPath(input.pathname) ? "block-401" : "redirect-signin" };
}

/**
 * Parse `DASHBOARD_SERVICE_TOKENS` (`name:token,name2:token2`) into a
 * token → name map. Entries without a colon or with an empty side are skipped.
 */
export function parseServiceTokens(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const name = trimmed.slice(0, colon).trim();
    const token = trimmed.slice(colon + 1).trim();
    if (!name || !token) continue;
    map.set(token, name);
  }
  return map;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time lookup: compares sha256 digests (equal length) of every token. */
function matchServiceToken(bearer: string, tokens: Map<string, string>): string | null {
  const given = sha256(bearer);
  let found: string | null = null;
  for (const [token, name] of tokens) {
    if (timingSafeEqual(given, sha256(token)) && found === null) found = name;
  }
  return found;
}

/** Strip control characters so a header can't forge extra log lines. */
function clean(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, " ");
}

function safeRecord(deps: GateDeps, event: GateEvent): void {
  try {
    deps.recordEvent(event);
  } catch {
    // The report is best-effort; it never changes the decision.
  }
}

/**
 * The testable core of the middleware. Never throws: any error allows the
 * request and logs `[auth-gate] error <METHOD> <path> <message>`.
 */
export async function runGate(input: GateInput, deps: GateDeps): Promise<GateResult> {
  const email = input.email ? input.email.trim().toLowerCase() : "";
  let who = email || "anon";
  try {
    if (isPublicPath(input.pathname, input.method)) return { action: "allow", who };

    let allowed = false;
    let role: Role | null = null;
    const service = input.bearer ? matchServiceToken(input.bearer, deps.serviceTokens) : null;
    if (service) {
      who = `service:${service}`;
      allowed = true;
      role = "editor";
    } else if (input.mode === "off") {
      return { action: "allow", who };
    } else {
      const access = await deps.resolveAccess(input.email);
      allowed = access.allowed;
      role = access.role;
      // Signed in but denied on the OAuth authorize page: let the route send
      // access_denied back to Claude instead of looping through sign-in.
      if (!allowed && email && input.pathname === OAUTH_AUTHORIZE_PATH) {
        return { action: "allow", who };
      }
    }

    const decision = decideGate({
      pathname: input.pathname,
      method: input.method,
      allowed,
      role,
      mode: input.mode,
    });
    let { action } = decision;
    if (action === "allow") return { action, who };

    // Paused: enforce behaves like log (allowed and recorded), viewer writes included.
    if (action !== "log-allow" && (await deps.isPaused())) action = "log-allow";

    const kind = action === "log-allow" ? "would-block" : "blocked";
    console.warn(
      `[auth-gate] ${kind} ${input.method} ${input.pathname} who=${clean(who)} ua=${clean(
        input.ua.slice(0, UA_LOG_CHARS),
      )}`,
    );
    if (!input.prefetch) safeRecord(deps, {
      kind,
      who,
      method: input.method,
      path: input.pathname,
      ua: input.ua,
      ...(decision.reason ? { reason: decision.reason } : {}),
    });
    return { action, who };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[auth-gate] error ${input.method} ${input.pathname} ${clean(message)}`,
    );
    return { action: "allow", who };
  }
}

/** Anything with a `get(name)` lookup, e.g. `Headers`. */
export interface HeaderLookup {
  get(name: string): string | null;
}

const HOST_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

function firstValue(raw: string | null): string {
  return (raw ?? "").split(",")[0]?.trim() ?? "";
}

/**
 * The public origin for the sign-in redirect. Next builds the middleware URL
 * from the bind address (e.g. `0.0.0.0:8080` in the container), so it can't
 * be trusted. Order: `AUTH_URL` / `NEXTAUTH_URL`, then `x-forwarded-proto`
 * + `x-forwarded-host` (or `host`), then the request URL's own origin.
 */
export function publicOrigin(
  env: { AUTH_URL?: string; NEXTAUTH_URL?: string },
  headers: HeaderLookup,
  fallbackOrigin: string,
): string {
  const configured = env.AUTH_URL || env.NEXTAUTH_URL;
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // fall through to the headers
    }
  }
  const host = firstValue(headers.get("x-forwarded-host")) || firstValue(headers.get("host"));
  if (host && HOST_RE.test(host)) {
    const forwardedProto = firstValue(headers.get("x-forwarded-proto")).toLowerCase();
    let proto = forwardedProto === "http" || forwardedProto === "https" ? forwardedProto : "";
    if (!proto) {
      try {
        proto = new URL(fallbackOrigin).protocol.replace(":", "");
      } catch {
        proto = "https";
      }
    }
    return `${proto}://${host}`;
  }
  return fallbackOrigin;
}
