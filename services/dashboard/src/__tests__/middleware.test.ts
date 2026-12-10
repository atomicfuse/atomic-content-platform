// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

type Handler = (req: NextRequest & { auth: unknown }, ctx: unknown) => Promise<Response>;

const authMock = vi.fn();
const recordMock = vi.fn();
const DENIED = { allowed: false, role: null, source: "none" };
const resolveMock = vi.fn(async (..._a: unknown[]): Promise<unknown> => DENIED);

const getMongoDbMock = vi.fn(async (): Promise<unknown> => ({}));
vi.mock("@/lib/mongo", () => ({ getMongoDb: (): Promise<unknown> => getMongoDbMock() }));

vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/lib/access", () => ({
  resolveAccess: (...a: unknown[]): Promise<unknown> => resolveMock(...a),
}));
vi.mock("@/lib/db/auth-gate-events", () => ({
  isGatePaused: vi.fn(async () => false),
  recordGateEvent: recordMock,
}));

/** A stand-in for next-auth's wrapper: runs the handler with no session. */
function passThroughWrapper(handler: Handler): (req: NextRequest, ctx: unknown) => Promise<Response> {
  return (req, ctx) => handler(Object.assign(req, { auth: null }), ctx);
}

async function loadMiddleware(): Promise<(req: NextRequest) => Promise<Response>> {
  vi.resetModules();
  const mod = await import("../middleware");
  return mod.default;
}

function request(
  path: string,
  headers: Record<string, string> = {},
  method = "GET",
): NextRequest {
  return new NextRequest(`http://0.0.0.0:8080${path}`, { headers, method });
}

/** A stand-in for next-auth's wrapper with a signed-in session. */
function signedInWrapper(email: string) {
  return (handler: Handler) => (req: NextRequest, ctx: unknown) =>
    handler(Object.assign(req, { auth: { user: { email } } }), ctx);
}

function isNext(res: Response): boolean {
  return res.headers.get("x-middleware-next") === "1";
}

describe("middleware", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    resolveMock.mockImplementation(async () => DENIED);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("AUTH_GATE_MODE", "enforce");
    vi.stubEnv("AUTH_URL", "https://dash.example.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("fails open when next-auth's wrapper throws", async () => {
    authMock.mockImplementation(() => async (): Promise<Response> => {
      throw new Error("session read failed");
    });
    const middleware = await loadMiddleware();
    const res = await middleware(request("/sites"));
    expect(isNext(res)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(
      "[auth-gate] error GET /sites session read failed",
    );
  });

  it("fails open when building the wrapper throws", async () => {
    authMock.mockImplementation(() => {
      throw new Error("bad auth config");
    });
    const middleware = await loadMiddleware();
    const res = await middleware(request("/api/sites/list"));
    expect(isNext(res)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(
      "[auth-gate] error GET /api/sites/list bad auth config",
    );
  });

  it("mode off returns next() without calling auth", async () => {
    vi.stubEnv("AUTH_GATE_MODE", "off");
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const res = await middleware(request("/sites"));
    expect(isNext(res)).toBe(true);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("a public path returns next() without calling auth", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    expect(isNext(await middleware(request("/icon.svg")))).toBe(true);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("enforce redirects a page to sign-in on the AUTH_URL origin", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const res = await middleware(request("/sites?x=1"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe(
      "https://dash.example.com/auth/signin?callbackUrl=%2Fsites%3Fx%3D1",
    );
  });

  it("enforce redirects on the forwarded origin when no env URL is set", async () => {
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "");
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const res = await middleware(
      request("/sites", {
        "x-forwarded-host": "dash.example.org",
        "x-forwarded-proto": "https",
      }),
    );
    expect(res.headers.get("location")).toBe(
      "https://dash.example.org/auth/signin?callbackUrl=%2Fsites",
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("neither AUTH_URL nor NEXTAUTH_URL is set"),
    );
  });

  it("enforce answers an API path with 401", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const res = await middleware(request("/api/sites/list"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "sign-in required" });
  });

  it("enforce sends a signed-out MCP authorize request to sign-in with its full query", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const path = "/api/mcp/oauth/authorize?client_id=c1&state=s%2F1&code_challenge=abc";
    const res = await middleware(request(path));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe("https://dash.example.com/auth/signin");
    expect(loc.searchParams.get("callbackUrl")).toBe(path);
  });

  it("enforce passes a signed-in but denied person through to the authorize route", async () => {
    authMock.mockImplementation(
      (handler: Handler) => (req: NextRequest, ctx: unknown) =>
        handler(Object.assign(req, { auth: { user: { email: "friend@gmail.com" } } }), ctx),
    );
    const middleware = await loadMiddleware();
    const res = await middleware(request("/api/mcp/oauth/authorize?client_id=c1"));
    expect(isNext(res)).toBe(true);
    const other = await middleware(request("/api/sites/list"));
    expect(other.status).toBe(401);
  });

  it("the MCP token endpoint and metadata pass without a session", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    expect(isNext(await middleware(request("/api/mcp/oauth/token")))).toBe(true);
    expect(isNext(await middleware(request("/.well-known/oauth-authorization-server")))).toBe(true);
    expect(isNext(await middleware(request("/api/mcp")))).toBe(true);
    expect(authMock).not.toHaveBeenCalled();
  });

  it("enforce answers a viewer's API write with 403 view-only", async () => {
    resolveMock.mockImplementation(async () => ({ allowed: true, role: "viewer", source: "list" }));
    authMock.mockImplementation(signedInWrapper("friend@gmail.com"));
    const middleware = await loadMiddleware();
    const res = await middleware(request("/api/sites/save", {}, "POST"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Your access is view-only" });
    expect(isNext(await middleware(request("/api/sites/list")))).toBe(true);
  });

  it("enforce lets an editor's API write through", async () => {
    resolveMock.mockImplementation(async () => ({ allowed: true, role: "editor", source: "domain" }));
    authMock.mockImplementation(signedInWrapper("staff@atomiclabs.io"));
    const middleware = await loadMiddleware();
    expect(isNext(await middleware(request("/api/sites/save", {}, "POST")))).toBe(true);
  });

  it("log mode lets a viewer's API write through and records it", async () => {
    vi.stubEnv("AUTH_GATE_MODE", "log");
    resolveMock.mockImplementation(async () => ({ allowed: true, role: "viewer", source: "list" }));
    authMock.mockImplementation(signedInWrapper("friend@gmail.com"));
    const middleware = await loadMiddleware();
    expect(isNext(await middleware(request("/api/sites/save", {}, "POST")))).toBe(true);
    expect(recordMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "would-block", reason: "viewer-write" }),
    );
  });

  it("enforce answers an expired session's server action with 401 JSON, not a redirect", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const res = await middleware(request("/sites", { "next-action": "abc123" }, "POST"));
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.json()).toEqual({ error: "sign-in required" });
  });

  it("strips _rsc from the sign-in callbackUrl", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    const res = await middleware(request("/sites?x=1&_rsc=1a2b3&y=2"));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("callbackUrl")).toBe("/sites?x=1&y=2");
    const only = await middleware(request("/sites?_rsc=1a2b3"));
    expect(new URL(only.headers.get("location")!).searchParams.get("callbackUrl")).toBe("/sites");
  });

  it("warms the Mongo connection once at module load", async () => {
    await loadMiddleware();
    expect(getMongoDbMock).toHaveBeenCalledTimes(1);
  });

  it("a failing warm-up connect is swallowed and the gate still works", async () => {
    getMongoDbMock.mockImplementationOnce(async () => {
      throw new Error("no mongo");
    });
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    await Promise.resolve();
    const res = await middleware(request("/api/sites/list"));
    expect(res.status).toBe(401);
  });

  it("does not record a router prefetch", async () => {
    authMock.mockImplementation(passThroughWrapper);
    const middleware = await loadMiddleware();
    await middleware(request("/sites", { "next-router-prefetch": "1" }));
    await middleware(request("/sites", { purpose: "prefetch" }));
    expect(recordMock).not.toHaveBeenCalled();
    await middleware(request("/sites"));
    expect(recordMock).toHaveBeenCalledTimes(1);
  });
});
