/**
 * The dashboard login gate. Thin by design: gather the inputs, call
 * `runGate` (src/lib/auth-gate.ts) and map its action to a response.
 *
 * Login Safety: anything that throws here — next-auth's session read
 * included — allows the request and logs `[auth-gate] error …`. Public paths
 * return before any session or Mongo work. `AUTH_GATE_MODE` unset = `log`,
 * which never blocks.
 */
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { resolveAccess } from "@/lib/access";
import {
  gateMode,
  isPublicPath,
  parseServiceTokens,
  publicOrigin,
  runGate,
} from "@/lib/auth-gate";
import type { GateResult } from "@/lib/auth-gate";
import { isGatePaused, recordGateEvent } from "@/lib/db/auth-gate-events";
import { getMongoDb } from "@/lib/mongo";

// Warm the Mongo connection at load so the first gated request doesn't pay
// for a cold connect (and hit the 1500 ms lookup timeout). Fire-and-forget.
try {
  getMongoDb().catch(() => {});
} catch {
  // never let a warm-up break the middleware
}

if (!process.env.AUTH_URL && !process.env.NEXTAUTH_URL) {
  console.warn(
    "[auth-gate] neither AUTH_URL nor NEXTAUTH_URL is set; the sign-in redirect " +
      "falls back to the x-forwarded-* / host headers",
  );
}

let tokenCache: { raw: string | undefined; map: Map<string, string> } | null = null;

function serviceTokens(): Map<string, string> {
  const raw = process.env.DASHBOARD_SERVICE_TOKENS;
  if (!tokenCache || tokenCache.raw !== raw) {
    tokenCache = { raw, map: parseServiceTokens(raw) };
  }
  return tokenCache.map;
}

function bearerOf(req: NextRequest): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? null;
}

/** Where to come back to after sign-in: the path and query, minus Next's `_rsc` cache-buster. */
function callbackPath(req: NextRequest): string {
  const params = new URLSearchParams(req.nextUrl.search);
  params.delete("_rsc");
  const query = params.toString();
  return `${req.nextUrl.pathname}${query ? `?${query}` : ""}`;
}

function toResponse(result: GateResult, req: NextRequest): Response {
  if (result.action === "block-401") {
    return NextResponse.json({ error: "sign-in required" }, { status: 401 });
  }
  if (result.action === "block-403") {
    return NextResponse.json({ error: "Your access is view-only" }, { status: 403 });
  }
  if (result.action === "redirect-signin") {
    // A server action (expired session) can't follow a redirect to an HTML
    // page; answer it like an API call so the client sees a clear failure.
    if (req.headers.has("next-action")) {
      return NextResponse.json({ error: "sign-in required" }, { status: 401 });
    }
    const origin = publicOrigin(
      { AUTH_URL: process.env.AUTH_URL, NEXTAUTH_URL: process.env.NEXTAUTH_URL },
      req.headers,
      req.nextUrl.origin,
    );
    const url = new URL("/auth/signin", origin);
    url.searchParams.set("callbackUrl", callbackPath(req));
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

function isPrefetch(req: NextRequest): boolean {
  return (
    req.headers.get("next-router-prefetch") === "1" ||
    req.headers.get("purpose")?.toLowerCase() === "prefetch"
  );
}

// next-auth's wrapper reads the session (refreshing its cookie) and sets
// `req.auth`. Built on first use, inside the fail-open try/catch.
type GatedFn = (
  req: NextRequest,
  ctx: { params: Promise<Record<string, never>> },
) => void | Response | Promise<void | Response>;

const makeGated = (): GatedFn => auth(async (req): Promise<Response> => {
  const result = await runGate(
    {
      pathname: req.nextUrl.pathname,
      method: req.method,
      ua: req.headers.get("user-agent") ?? "",
      bearer: bearerOf(req),
      email: req.auth?.user?.email ?? null,
      mode: gateMode(process.env.AUTH_GATE_MODE),
      prefetch: isPrefetch(req),
    },
    {
      resolveAccess,
      serviceTokens: serviceTokens(),
      isPaused: isGatePaused,
      recordEvent: recordGateEvent,
    },
  );
  return toResponse(result, req);
});

let gated: GatedFn | null = null;

// The wrapper hands its second argument to our handler only, which ignores it.
const NO_ROUTE_CONTEXT = { params: Promise.resolve({}) };

export default async function middleware(req: NextRequest): Promise<Response> {
  const { pathname } = req.nextUrl;
  try {
    // `off` skips all gate work, next-auth's session read included.
    if (gateMode(process.env.AUTH_GATE_MODE) === "off") return NextResponse.next();
    if (isPublicPath(pathname, req.method)) return NextResponse.next();
    gated ??= makeGated();
    return (await gated(req, NO_ROUTE_CONTEXT)) ?? NextResponse.next();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[auth-gate] error ${req.method} ${pathname} ${message.replace(/[\r\n]+/g, " ")}`,
    );
    return NextResponse.next();
  }
}

export const config = {
  runtime: "nodejs",
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
