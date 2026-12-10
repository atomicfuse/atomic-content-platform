import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  runGate,
  decideGate,
  isPublicPath,
  parseServiceTokens,
  gateMode,
  publicOrigin,
} from "../auth-gate";
import type { GateDeps, GateInput } from "../auth-gate";
import type { AccessResult } from "../access";

const DENIED: AccessResult = { allowed: false, role: null, source: "none" };
const STAFF: AccessResult = { allowed: true, role: "editor", source: "domain" };
const VIEWER: AccessResult = { allowed: true, role: "viewer", source: "list" };

function makeDeps(overrides: Partial<GateDeps> = {}): GateDeps {
  return {
    resolveAccess: vi.fn(async (): Promise<AccessResult> => DENIED),
    serviceTokens: new Map<string, string>(),
    isPaused: vi.fn(async (): Promise<boolean> => false),
    recordEvent: vi.fn(),
    ...overrides,
  };
}

function makeInput(overrides: Partial<GateInput> = {}): GateInput {
  return {
    pathname: "/sites",
    method: "GET",
    ua: "Mozilla/5.0 test",
    bearer: null,
    email: null,
    mode: "enforce",
    ...overrides,
  };
}

describe("runGate", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("Login Safety 1: allows when resolveAccess throws, even in enforce", async () => {
    const deps = makeDeps({
      resolveAccess: vi.fn(async (): Promise<AccessResult> => {
        throw new Error("mongo down");
      }),
    });
    const result = await runGate(
      makeInput({ email: "friend@gmail.com", mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("allow");
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[auth-gate] error GET /sites mongo down"),
    );
  });

  it("Login Safety 1: allows when isPaused throws in enforce", async () => {
    const deps = makeDeps({
      isPaused: vi.fn(async (): Promise<boolean> => {
        throw new Error("boom");
      }),
    });
    const result = await runGate(makeInput({ mode: "enforce" }), deps);
    expect(result.action).toBe("allow");
  });

  it("Login Safety 1: a throwing recordEvent does not change the decision", async () => {
    const deps = makeDeps({
      recordEvent: vi.fn(() => {
        throw new Error("record failed");
      }),
    });
    const result = await runGate(makeInput({ mode: "log" }), deps);
    expect(result.action).toBe("log-allow");
  });

  it("Login Safety 3: paused + enforce turns a denied request into log-allow", async () => {
    const deps = makeDeps({ isPaused: vi.fn(async (): Promise<boolean> => true) });
    const result = await runGate(
      makeInput({ email: "friend@gmail.com", mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("log-allow");
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "would-block", who: "friend@gmail.com" }),
    );
  });

  it("Login Safety 2: log-allow records one event with who, method, path, ua", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({
        pathname: "/api/sites/list",
        method: "POST",
        ua: "curl/8.0",
        email: " Friend@Gmail.com ",
        mode: "log",
      }),
      deps,
    );
    expect(result).toEqual({ action: "log-allow", who: "friend@gmail.com" });
    expect(deps.recordEvent).toHaveBeenCalledTimes(1);
    expect(deps.recordEvent).toHaveBeenCalledWith({
      kind: "would-block",
      who: "friend@gmail.com",
      method: "POST",
      path: "/api/sites/list",
      ua: "curl/8.0",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "[auth-gate] would-block POST /api/sites/list who=friend@gmail.com ua=curl/8.0",
    );
  });

  it("Login Safety 2: an allow decision records nothing", async () => {
    const deps = makeDeps({
      resolveAccess: vi.fn(async (): Promise<AccessResult> => STAFF),
    });
    const result = await runGate(
      makeInput({ email: "staff@atomiclabs.io", mode: "enforce" }),
      deps,
    );
    expect(result).toEqual({ action: "allow", who: "staff@atomiclabs.io" });
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("records a blocked event and logs it in enforce", async () => {
    const deps = makeDeps();
    const result = await runGate(makeInput({ mode: "enforce" }), deps);
    expect(result).toEqual({ action: "redirect-signin", who: "anon" });
    expect(deps.recordEvent).toHaveBeenCalledWith({
      kind: "blocked",
      who: "anon",
      method: "GET",
      path: "/sites",
      ua: "Mozilla/5.0 test",
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "[auth-gate] blocked GET /sites who=anon ua=Mozilla/5.0 test",
    );
  });

  it("logs only the first 60 chars of the user agent, without control chars", async () => {
    const deps = makeDeps();
    const ua = `${"a".repeat(58)}\nb${"c".repeat(40)}`;
    await runGate(makeInput({ mode: "log", ua }), deps);
    expect(warnSpy).toHaveBeenCalledWith(
      `[auth-gate] would-block GET /sites who=anon ua=${"a".repeat(58)} b`,
    );
  });

  it("Review Focus 4: OPTIONS /api/subscribe with no cookie passes in enforce", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({ pathname: "/api/subscribe", method: "OPTIONS", mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("allow");
    expect(deps.resolveAccess).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("OPTIONS on any path passes as public (CORS preflight)", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({ pathname: "/api/sites/list", method: "OPTIONS", mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("allow");
    expect(deps.resolveAccess).not.toHaveBeenCalled();
  });

  it("a public path never calls resolveAccess", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({ pathname: "/health", mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("allow");
    expect(deps.resolveAccess).not.toHaveBeenCalled();
  });

  it("a known service token is allowed as service:<name> without resolveAccess", async () => {
    const deps = makeDeps({ serviceTokens: parseServiceTokens("ops:abc123,bulk:def456") });
    const result = await runGate(
      makeInput({ pathname: "/api/sites/list", bearer: "def456", mode: "enforce" }),
      deps,
    );
    expect(result).toEqual({ action: "allow", who: "service:bulk" });
    expect(deps.resolveAccess).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("an unknown bearer token falls back to the session email", async () => {
    const deps = makeDeps({ serviceTokens: parseServiceTokens("ops:abc123") });
    const result = await runGate(
      makeInput({ pathname: "/api/sites/list", bearer: "abc12", mode: "enforce" }),
      deps,
    );
    expect(result).toEqual({ action: "block-401", who: "anon" });
  });

  it("mode off allows without calling resolveAccess", async () => {
    const deps = makeDeps();
    const result = await runGate(makeInput({ mode: "off" }), deps);
    expect(result.action).toBe("allow");
    expect(deps.resolveAccess).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("a prefetch is decided as usual but not recorded", async () => {
    const deps = makeDeps();
    const logged = await runGate(makeInput({ mode: "log", prefetch: true }), deps);
    expect(logged.action).toBe("log-allow");
    const blocked = await runGate(makeInput({ mode: "enforce", prefetch: true }), deps);
    expect(blocked.action).toBe("redirect-signin");
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("a non-prefetch request is still recorded", async () => {
    const deps = makeDeps();
    await runGate(makeInput({ mode: "log", prefetch: false }), deps);
    expect(deps.recordEvent).toHaveBeenCalledTimes(1);
  });

  it("enforce lets a signed-in but denied person reach the OAuth authorize route", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({
        pathname: "/api/mcp/oauth/authorize",
        email: "friend@gmail.com",
        mode: "enforce",
      }),
      deps,
    );
    expect(result).toEqual({ action: "allow", who: "friend@gmail.com" });
    expect(deps.resolveAccess).toHaveBeenCalledWith("friend@gmail.com");
  });

  it("enforce still sends a signed-out OAuth authorize request to sign-in", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({ pathname: "/api/mcp/oauth/authorize", email: null, mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("redirect-signin");
  });

  it("the signed-in exemption covers only the authorize path", async () => {
    const deps = makeDeps();
    const result = await runGate(
      makeInput({ pathname: "/api/sites/list", email: "friend@gmail.com", mode: "enforce" }),
      deps,
    );
    expect(result.action).toBe("block-401");
    const page = await runGate(
      makeInput({ pathname: "/sites", email: "friend@gmail.com", mode: "enforce" }),
      deps,
    );
    expect(page.action).toBe("redirect-signin");
  });

  describe("viewer is look-only on the API", () => {
    const viewerDeps = (overrides: Partial<GateDeps> = {}): GateDeps =>
      makeDeps({
        resolveAccess: vi.fn(async (): Promise<AccessResult> => VIEWER),
        ...overrides,
      });

    it("enforce: a viewer's POST to a gated API path → block-403, recorded as blocked", async () => {
      const deps = viewerDeps();
      const result = await runGate(
        makeInput({
          pathname: "/api/sites/save",
          method: "POST",
          email: "friend@gmail.com",
          mode: "enforce",
        }),
        deps,
      );
      expect(result).toEqual({ action: "block-403", who: "friend@gmail.com" });
      expect(deps.recordEvent).toHaveBeenCalledWith({
        kind: "blocked",
        who: "friend@gmail.com",
        method: "POST",
        path: "/api/sites/save",
        ua: "Mozilla/5.0 test",
        reason: "viewer-write",
      });
    });

    it.each(["PUT", "PATCH", "DELETE"])("enforce: a viewer's %s is blocked too", async (method) => {
      const result = await runGate(
        makeInput({ pathname: "/api/x", method, email: "friend@gmail.com", mode: "enforce" }),
        viewerDeps(),
      );
      expect(result.action).toBe("block-403");
    });

    it.each(["GET", "HEAD"])("enforce: a viewer's %s is allowed and not recorded", async (method) => {
      const deps = viewerDeps();
      const result = await runGate(
        makeInput({ pathname: "/api/sites/list", method, email: "friend@gmail.com", mode: "enforce" }),
        deps,
      );
      expect(result.action).toBe("allow");
      expect(deps.recordEvent).not.toHaveBeenCalled();
    });

    it.each(["POST", "DELETE"])(
      "enforce: a viewer's %s to /api/settings/mcp-tokens (their own tokens) is allowed",
      async (method) => {
        const deps = viewerDeps();
        const result = await runGate(
          makeInput({ pathname: "/api/settings/mcp-tokens", method, email: "friend@gmail.com", mode: "enforce" }),
          deps,
        );
        expect(result.action).toBe("allow");
        expect(deps.recordEvent).not.toHaveBeenCalled();
      },
    );

    it("enforce: a viewer's DELETE to /api/settings/mcp-tokens/all (admin only) → block-403", async () => {
      const result = await runGate(
        makeInput({ pathname: "/api/settings/mcp-tokens/all", method: "DELETE", email: "friend@gmail.com", mode: "enforce" }),
        viewerDeps(),
      );
      expect(result.action).toBe("block-403");
    });

    it("enforce: the exemption is the exact path, not a prefix", async () => {
      const result = await runGate(
        makeInput({ pathname: "/api/settings/mcp-tokens-other", method: "POST", email: "friend@gmail.com", mode: "enforce" }),
        viewerDeps(),
      );
      expect(result.action).toBe("block-403");
    });

    it("enforce: a viewer's page request is allowed (server actions check roles themselves)", async () => {
      const result = await runGate(
        makeInput({ pathname: "/sites", method: "POST", email: "friend@gmail.com", mode: "enforce" }),
        viewerDeps(),
      );
      expect(result.action).toBe("allow");
    });

    it("enforce: an editor's POST is allowed", async () => {
      const deps = makeDeps({ resolveAccess: vi.fn(async (): Promise<AccessResult> => STAFF) });
      const result = await runGate(
        makeInput({ pathname: "/api/sites/save", method: "POST", email: "staff@atomiclabs.io", mode: "enforce" }),
        deps,
      );
      expect(result.action).toBe("allow");
      expect(deps.recordEvent).not.toHaveBeenCalled();
    });

    it("enforce: a service token counts as editor for writes", async () => {
      const deps = viewerDeps({ serviceTokens: parseServiceTokens("ops:abc123") });
      const result = await runGate(
        makeInput({ pathname: "/api/sites/save", method: "POST", bearer: "abc123", mode: "enforce" }),
        deps,
      );
      expect(result).toEqual({ action: "allow", who: "service:ops" });
      expect(deps.resolveAccess).not.toHaveBeenCalled();
    });

    it("enforce: a viewer's POST to a public path is unaffected", async () => {
      const deps = viewerDeps();
      const result = await runGate(
        makeInput({ pathname: "/api/subscribe", method: "POST", email: "friend@gmail.com", mode: "enforce" }),
        deps,
      );
      expect(result.action).toBe("allow");
      expect(deps.resolveAccess).not.toHaveBeenCalled();
    });

    it("enforce: a viewer can still answer the MCP OAuth consent page", async () => {
      const result = await runGate(
        makeInput({
          pathname: "/api/mcp/oauth/authorize",
          method: "POST",
          email: "friend@gmail.com",
          mode: "enforce",
        }),
        viewerDeps(),
      );
      expect(result.action).toBe("allow");
    });

    it("log: a viewer's POST is allowed and recorded as would-block with reason viewer-write", async () => {
      const deps = viewerDeps();
      const result = await runGate(
        makeInput({ pathname: "/api/sites/save", method: "POST", email: "friend@gmail.com", mode: "log" }),
        deps,
      );
      expect(result.action).toBe("log-allow");
      expect(deps.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "would-block", reason: "viewer-write", who: "friend@gmail.com" }),
      );
    });

    it("paused enforce: a viewer's POST is allowed and recorded as would-block", async () => {
      const deps = viewerDeps({ isPaused: vi.fn(async (): Promise<boolean> => true) });
      const result = await runGate(
        makeInput({ pathname: "/api/sites/save", method: "POST", email: "friend@gmail.com", mode: "enforce" }),
        deps,
      );
      expect(result.action).toBe("log-allow");
      expect(deps.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "would-block", reason: "viewer-write" }),
      );
    });

    it("off: a viewer's POST is allowed without lookups", async () => {
      const deps = viewerDeps();
      const result = await runGate(
        makeInput({ pathname: "/api/sites/save", method: "POST", email: "friend@gmail.com", mode: "off" }),
        deps,
      );
      expect(result.action).toBe("allow");
      expect(deps.resolveAccess).not.toHaveBeenCalled();
    });
  });

  it("log mode never blocks a denied caller", async () => {
    const deps = makeDeps();
    for (const pathname of ["/", "/sites", "/api/sites/list"]) {
      const result = await runGate(makeInput({ pathname, mode: "log" }), deps);
      expect(result.action).toBe("log-allow");
    }
  });
});

describe("isPublicPath", () => {
  it.each([
    ["/api/auth/callback/google", "GET"],
    ["/auth/signin", "GET"],
    ["/health", "GET"],
    ["/api/subscribe", "POST"],
    ["/api/subscribe", "OPTIONS"],
    ["/api/agent/image-callback", "POST"],
    ["/api/cache/invalidate", "POST"],
    ["/_next/static/x.js", "GET"],
    ["/favicon.ico", "GET"],
    ["/api/sites/list", "OPTIONS"],
    ["/icon.svg", "GET"],
    ["/_next/image", "GET"],
    ["/_next/webpack-hmr", "GET"],
    ["/_next/data/build/sites.json", "GET"],
    ["/_next", "GET"],
    ["/.well-known/oauth-authorization-server", "GET"],
    ["/.well-known/oauth-protected-resource", "GET"],
    ["/.well-known", "GET"],
    ["/api/mcp", "POST"],
    ["/api/mcp", "GET"],
    ["/api/mcp/oauth/register", "POST"],
    ["/api/mcp/oauth/token", "POST"],
    ["/api/mcp/oauth/revoke", "POST"],
  ])("%s %s is public", (pathname, method) => {
    expect(isPublicPath(pathname, method)).toBe(true);
  });

  it.each([
    ["/api/sites/list", "GET"],
    ["/sites", "GET"],
    ["/", "GET"],
    ["/api/subscribe-admin", "GET"],
    ["/guide", "GET"],
    ["/healthz", "GET"],
    ["/authors", "GET"],
    ["/api/authz", "GET"],
    ["/guide/01-overview", "GET"],
    ["/guide/01-overview.md", "GET"],
    ["/guide/30-access.md", "GET"],
    ["/guide/a/b.md", "GET"],
    ["/_nextx", "GET"],
    ["/icon.svg.bak", "GET"],
    ["/api/mcp/oauth/authorize", "GET"],
    ["/api/mcpx", "POST"],
    ["/api/mcp/other", "POST"],
    ["/api/mcp/oauth", "GET"],
    ["/api/mcp/oauth/tokenx", "POST"],
    ["/api/mcp/oauth/register/extra", "POST"],
    ["/.well-knownx/foo", "GET"],
  ])("%s %s is not public", (pathname, method) => {
    expect(isPublicPath(pathname, method)).toBe(false);
  });
});

describe("decideGate", () => {
  const modes = ["off", "log", "enforce"] as const;

  it.each(modes)("allowed → allow in %s", (mode) => {
    expect(decideGate({ pathname: "/sites", method: "GET", allowed: true, mode })).toEqual({
      action: "allow",
    });
  });

  it("not allowed + off → allow", () => {
    expect(
      decideGate({ pathname: "/sites", method: "GET", allowed: false, mode: "off" }),
    ).toEqual({ action: "allow" });
  });

  it("not allowed + log → log-allow", () => {
    expect(
      decideGate({ pathname: "/sites", method: "GET", allowed: false, mode: "log" }),
    ).toEqual({ action: "log-allow" });
  });

  it("not allowed + enforce + API path → block-401", () => {
    expect(
      decideGate({ pathname: "/api/sites/list", method: "GET", allowed: false, mode: "enforce" }),
    ).toEqual({ action: "block-401" });
  });

  it("not allowed + enforce + page path → redirect-signin", () => {
    expect(
      decideGate({ pathname: "/sites", method: "GET", allowed: false, mode: "enforce" }),
    ).toEqual({ action: "redirect-signin" });
  });

  it("not allowed + enforce + the OAuth authorize page → redirect-signin (a browser hop)", () => {
    expect(
      decideGate({
        pathname: "/api/mcp/oauth/authorize",
        method: "GET",
        allowed: false,
        mode: "enforce",
      }),
    ).toEqual({ action: "redirect-signin" });
  });

  it("not allowed + enforce + other MCP OAuth API paths stay block-401", () => {
    expect(
      decideGate({
        pathname: "/api/mcp/oauth/authorizex",
        method: "GET",
        allowed: false,
        mode: "enforce",
      }),
    ).toEqual({ action: "block-401" });
  });

  it("allowed viewer + enforce + API write → block-403 (viewer-write)", () => {
    expect(
      decideGate({ pathname: "/api/x", method: "POST", allowed: true, role: "viewer", mode: "enforce" }),
    ).toEqual({ action: "block-403", reason: "viewer-write" });
  });

  it("allowed viewer + log + API write → log-allow (viewer-write)", () => {
    expect(
      decideGate({ pathname: "/api/x", method: "post", allowed: true, role: "viewer", mode: "log" }),
    ).toEqual({ action: "log-allow", reason: "viewer-write" });
  });

  it("allowed viewer + off → allow", () => {
    expect(
      decideGate({ pathname: "/api/x", method: "POST", allowed: true, role: "viewer", mode: "off" }),
    ).toEqual({ action: "allow" });
  });

  it("allowed viewer + API read → allow", () => {
    expect(
      decideGate({ pathname: "/api/x", method: "GET", allowed: true, role: "viewer", mode: "enforce" }),
    ).toEqual({ action: "allow" });
  });

  it.each(["editor", "admin"] as const)("allowed %s + API write → allow", (role) => {
    expect(
      decideGate({ pathname: "/api/x", method: "DELETE", allowed: true, role, mode: "enforce" }),
    ).toEqual({ action: "allow" });
  });

  it("a public path → allow even when not allowed and enforcing", () => {
    expect(
      decideGate({
        pathname: "/api/subscribe",
        method: "POST",
        allowed: false,
        mode: "enforce",
      }),
    ).toEqual({ action: "allow" });
  });
});

describe("parseServiceTokens", () => {
  it("maps token → name", () => {
    const map = parseServiceTokens("ops:abc, bulk:def");
    expect(map).toEqual(
      new Map([
        ["abc", "ops"],
        ["def", "bulk"],
      ]),
    );
  });

  it("returns an empty map for undefined or empty", () => {
    expect(parseServiceTokens(undefined).size).toBe(0);
    expect(parseServiceTokens("").size).toBe(0);
  });

  it("skips entries without a colon or with an empty side", () => {
    expect(parseServiceTokens("nocolon,ops:abc,:x,y:").size).toBe(1);
  });

  it("keeps colons inside the token", () => {
    expect(parseServiceTokens("ops:a:b").get("a:b")).toBe("ops");
  });
});

describe("gateMode", () => {
  it("defaults to log when unset or unknown", () => {
    expect(gateMode(undefined)).toBe("log");
    expect(gateMode("")).toBe("log");
    expect(gateMode("block")).toBe("log");
  });

  it("is case-insensitive", () => {
    expect(gateMode("ENFORCE")).toBe("enforce");
    expect(gateMode(" Off ")).toBe("off");
    expect(gateMode("log")).toBe("log");
  });
});

describe("publicOrigin", () => {
  const FALLBACK = "http://0.0.0.0:8080";

  it("uses AUTH_URL's origin when set", () => {
    const h = new Headers({ host: "evil.example.com", "x-forwarded-host": "x.example.com" });
    expect(
      publicOrigin({ AUTH_URL: "https://dash.example.com/api/auth" }, h, FALLBACK),
    ).toBe("https://dash.example.com");
  });

  it("falls back to NEXTAUTH_URL when AUTH_URL is unset", () => {
    expect(
      publicOrigin({ NEXTAUTH_URL: "https://dash.example.com" }, new Headers(), FALLBACK),
    ).toBe("https://dash.example.com");
  });

  it("uses x-forwarded-proto + x-forwarded-host when no env is set", () => {
    const h = new Headers({
      host: "0.0.0.0:8080",
      "x-forwarded-host": "dash.example.com, proxy.internal",
      "x-forwarded-proto": "https,http",
    });
    expect(publicOrigin({}, h, FALLBACK)).toBe("https://dash.example.com");
  });

  it("uses the host header when there is no forwarded host", () => {
    const h = new Headers({ host: "dash.example.com", "x-forwarded-proto": "https" });
    expect(publicOrigin({}, h, FALLBACK)).toBe("https://dash.example.com");
  });

  it("takes the protocol from the fallback when no forwarded proto", () => {
    const h = new Headers({ host: "localhost:3000" });
    expect(publicOrigin({}, h, "http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("uses the request origin when nothing else is available", () => {
    expect(publicOrigin({}, new Headers(), FALLBACK)).toBe(FALLBACK);
  });

  it("ignores a malformed forwarded host", () => {
    const h = new Headers({ "x-forwarded-host": "evil.com/path?x=" });
    expect(publicOrigin({}, h, FALLBACK)).toBe(FALLBACK);
  });

  it("ignores an unparsable env URL", () => {
    const h = new Headers({ host: "dash.example.com", "x-forwarded-proto": "https" });
    expect(publicOrigin({ AUTH_URL: "not a url" }, h, FALLBACK)).toBe(
      "https://dash.example.com",
    );
  });
});
