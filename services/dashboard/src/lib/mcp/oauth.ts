/**
 * Shared helpers for the MCP OAuth 2.1 endpoints (Claude connectors):
 * the public base URL, request-body parsing, redirect-URI rules and PKCE.
 * Never log tokens, codes or verifiers.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { publicOrigin } from "../auth-gate";
import { publicBaseUrl } from "../public-url";

const MAX_BODY_CHARS = 64 * 1024;
const MAX_REDIRECT_URI_CHARS = 2048;
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
/** An S256 challenge is base64url(sha256(...)) = 43 chars, no padding. */
const S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * The OAuth issuer: the dashboard's public base URL (`publicBaseUrl`, the one
 * helper for the AUTH_URL / NEXTAUTH_URL rule). Empty when neither is set.
 */
export function oauthBase(): string {
  return publicBaseUrl();
}

/**
 * `oauthBase()`, or when neither env URL is set, the public origin from the
 * request's forwarded / host headers (the gate's `publicOrigin` rule).
 */
export function requestBase(req: Request): string {
  return oauthBase() || publicOrigin({}, req.headers, new URL(req.url).origin);
}

/** JSON response that is never cached (tokens, codes, client ids). */
export function noStoreJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
    },
  });
}

/** An OAuth error body (`{ error }`, optional description), never cached. */
export function oauthError(error: string, status: number, description?: string): Response {
  return noStoreJson(description ? { error, error_description: description } : { error }, status);
}

/**
 * Read a form-encoded or JSON body into string fields. Non-string JSON
 * values are dropped. Returns null for an unreadable, oversized or
 * malformed body.
 */
export async function readParams(req: Request): Promise<Record<string, string> | null> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return null;
  }
  if (text.length > MAX_BODY_CHARS) return null;
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/**
 * The only https redirect URIs a client may register: Claude's connector
 * callbacks, matched exactly. Anything else could be an attacker's server
 * collecting codes, so it is refused at /register and re-checked at
 * /authorize. Loopback http (localhost, 127.0.0.1, [::1]; any port and path)
 * is also allowed, for desktop clients and local testing.
 */
export const ALLOWED_HTTPS_REDIRECT_URIS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];

const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** True when a client may use `raw` as a redirect URI (see the allowlist above). */
export function isAllowedRedirectUri(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_REDIRECT_URI_CHARS) {
    return false;
  }
  if (ALLOWED_HTTPS_REDIRECT_URIS.includes(raw)) return true;
  if (raw.includes("#")) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
}

const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_PER_WINDOW = 20;
const MAX_TRACKED_IPS = 10_000;
const registerHits = new Map<string, number[]>();

/**
 * The caller's IP for rate limiting: the RIGHTMOST `x-forwarded-for` entry,
 * the hop CloudGrid's proxy appended. Entries to its left come from the
 * client and can be anything. "unknown" when missing.
 */
export function clientIp(headers: { get(name: string): string | null }): string {
  const entries = (headers.get("x-forwarded-for") ?? "").split(",");
  return entries[entries.length - 1]?.trim() || "unknown";
}

/**
 * Drop entries whose last hit is outside the window, oldest first, then evict
 * the least recently seen until there is room for one more. The map is kept
 * in last-seen order (each hit re-inserts its key), so both scans stop early.
 */
function makeRoomForNewIp(now: number): void {
  for (const [key, times] of registerHits) {
    const last = times[times.length - 1] ?? 0;
    if (now - last < REGISTER_WINDOW_MS) break;
    registerHits.delete(key);
  }
  while (registerHits.size >= MAX_TRACKED_IPS) {
    const oldest = registerHits.keys().next();
    if (oldest.done) break;
    registerHits.delete(oldest.value);
  }
}

/**
 * In-memory sliding window: 20 registrations per IP per hour. true = allowed.
 * Tracks at most 10 000 IPs, evicting the least recently seen.
 */
export function checkRegisterRate(ip: string): boolean {
  const now = Date.now();
  const previous = registerHits.get(ip);
  if (previous) {
    registerHits.delete(ip); // re-inserted below, so the map stays in last-seen order
  } else if (registerHits.size >= MAX_TRACKED_IPS) {
    makeRoomForNewIp(now);
  }
  const recent = (previous ?? []).filter((t) => now - t < REGISTER_WINDOW_MS);
  if (recent.length >= REGISTER_PER_WINDOW) {
    registerHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  registerHits.set(ip, recent);
  return true;
}

/** Test helper: how many IPs the limiter tracks. */
export function registerTrackedIpsForTests(): number {
  return registerHits.size;
}

/** Test helper. */
export function resetRegisterRateForTests(): void {
  registerHits.clear();
}

/** True when `challenge` has the shape of an S256 code challenge. */
export function isS256Challenge(challenge: string): boolean {
  return S256_CHALLENGE_RE.test(challenge);
}

/** PKCE S256: `base64url(sha256(verifier)) === challenge`, compared in constant time. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!VERIFIER_RE.test(verifier)) return false;
  const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/** Error message only, so no request data ends up in logs. */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
