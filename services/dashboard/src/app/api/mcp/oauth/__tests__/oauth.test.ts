// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeFakeDb } from "@/lib/mcp/__tests__/fake-db";

const fake = makeFakeDb();
vi.mock("@/lib/mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: (): Promise<unknown> => authMock() }));

const resolveAccess = vi.fn();
vi.mock("@/lib/access", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/access")>();
  return { ...real, resolveAccess: (email: string): Promise<unknown> => resolveAccess(email) };
});

import { POST as register } from "../register/route";
import { GET as authorize, POST as authorizePost } from "../authorize/route";
import { POST as token } from "../token/route";
import { POST as revoke } from "../revoke/route";
import { GET as protectedResource } from "../../../../.well-known/oauth-protected-resource/route";
import { GET as authServer } from "../../../../.well-known/oauth-authorization-server/route";
import { verifyBearer } from "@/lib/mcp/tokens";
import { resetMcpIndexesForTests } from "@/lib/mcp/collections";
import { resetRegisterRateForTests } from "@/lib/mcp/oauth";

const BASE = "https://dash.example.com";
const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE_COM_CB = "https://claude.com/api/mcp/auth_callback";
const VERIFIER = "a-verifier-that-is-long-enough-to-pass-the-43-char-minimum_~.";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

const ALLOWED = { allowed: true, role: "editor", source: "domain" };
const DENIED = { allowed: false, role: null, source: "none" };
const STAFF = { user: { email: "Staff@AtomicLabs.io" } };
const BOSS = { user: { email: "boss@example.com" } };

function jsonPost(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function formPost(path: string, fields: Record<string, string>): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

async function registerClaude(redirectUris: string[] = [CLAUDE_CB]): Promise<string> {
  const res = await register(
    jsonPost("/api/mcp/oauth/register", { client_name: "Claude", redirect_uris: redirectUris }),
  );
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

function authorizePath(params: Record<string, string>): string {
  return `/api/mcp/oauth/authorize?${new URLSearchParams(params).toString()}`;
}

function authorizeRequest(params: Record<string, string>): Request {
  return new Request(`http://localhost${authorizePath(params)}`);
}

function authorizeParams(clientId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_CB,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "st-123",
    scope: "mcp",
    ...extra,
  };
}

function nonceFrom(html: string): string {
  const match = /name="nonce" value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error("no nonce in consent page");
  return match[1];
}

/** GET the consent page and return its nonce. */
async function consentNonce(params: Record<string, string>): Promise<string> {
  const res = await authorize(authorizeRequest(params));
  expect(res.status).toBe(200);
  return nonceFrom(await res.text());
}

/** POST the consent form back to the same authorize URL. */
function decide(params: Record<string, string>, fields: Record<string, string>): Promise<Response> {
  return authorizePost(formPost(authorizePath(params), fields));
}

async function getCode(clientId: string, extra: Record<string, string> = {}): Promise<string> {
  const params = authorizeParams(clientId, extra);
  const nonce = await consentNonce(params);
  const res = await decide(params, { nonce, decision: "allow" });
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("location")!);
  return loc.searchParams.get("code")!;
}

function exchange(fields: Record<string, string>): Promise<Response> {
  return token(formPost("/api/mcp/oauth/token", fields));
}

function metadataRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://0.0.0.0:8080${path}`, { headers });
}

describe("MCP OAuth endpoints", () => {
  beforeEach(() => {
    fake.cols.clear();
    resetMcpIndexesForTests();
    resetRegisterRateForTests();
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", `${BASE}/`);
    authMock.mockReset();
    authMock.mockResolvedValue(STAFF);
    resolveAccess.mockReset();
    resolveAccess.mockResolvedValue(ALLOWED);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("metadata", () => {
    it("protected-resource metadata points at the MCP endpoint and this server", async () => {
      const res = await protectedResource(metadataRequest("/.well-known/oauth-protected-resource"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        resource: `${BASE}/api/mcp`,
        authorization_servers: [BASE],
      });
    });

    it("authorization-server metadata lists the endpoints (RFC 8414)", async () => {
      const res = await authServer(metadataRequest("/.well-known/oauth-authorization-server"));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        issuer: BASE,
        authorization_endpoint: `${BASE}/api/mcp/oauth/authorize`,
        token_endpoint: `${BASE}/api/mcp/oauth/token`,
        registration_endpoint: `${BASE}/api/mcp/oauth/register`,
        revocation_endpoint: `${BASE}/api/mcp/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    });

    it("prefers AUTH_URL over NEXTAUTH_URL, reduced to its origin", async () => {
      vi.stubEnv("AUTH_URL", "https://auth.example.com/api/auth");
      const res = await authServer(metadataRequest("/.well-known/oauth-authorization-server"));
      expect(((await res.json()) as { issuer: string }).issuer).toBe("https://auth.example.com");
    });

    it("falls back to the forwarded host when no base URL is configured", async () => {
      vi.stubEnv("NEXTAUTH_URL", "");
      const headers = { "x-forwarded-host": "dash.example.org", "x-forwarded-proto": "https" };
      const as = await authServer(metadataRequest("/.well-known/oauth-authorization-server", headers));
      expect(((await as.json()) as { issuer: string }).issuer).toBe("https://dash.example.org");
      const pr = await protectedResource(
        metadataRequest("/.well-known/oauth-protected-resource", headers),
      );
      expect(await pr.json()).toEqual({
        resource: "https://dash.example.org/api/mcp",
        authorization_servers: ["https://dash.example.org"],
      });
    });
  });

  describe("register", () => {
    it("registers a client with Claude's callback → 201 with client_id", async () => {
      const res = await register(
        jsonPost("/api/mcp/oauth/register", { client_name: "Claude", redirect_uris: [CLAUDE_CB] }),
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.client_id).toEqual(expect.any(String));
      expect(body.redirect_uris).toEqual([CLAUDE_CB]);
      expect(body.token_endpoint_auth_method).toBe("none");
      expect(fake.cols.get("mcp_clients")!.docs).toHaveLength(1);
    });

    it.each([
      CLAUDE_CB,
      CLAUDE_COM_CB,
      "http://localhost:6274/oauth/callback",
      "http://127.0.0.1:33418/callback",
      "http://localhost/cb",
      "http://[::1]:8080/any/path",
    ])("accepts the allowlisted redirect %s", async (uri) => {
      const res = await register(
        jsonPost("/api/mcp/oauth/register", { client_name: "Desktop", redirect_uris: [uri] }),
      );
      expect(res.status).toBe(201);
    });

    it.each([
      [["https://evil.example.com/cb"]],
      [["https://claude.ai/api/mcp/auth_callback/"]],
      [["https://claude.ai/api/mcp/auth_callback?x=1"]],
      [["https://claude.ai/other"]],
      [["https://claude.ai.evil.com/api/mcp/auth_callback"]],
      [["http://claude.ai/api/mcp/auth_callback"]],
      [["http://evil.example.com/cb"]],
      [["http://localhost.evil.com/cb"]],
      [["https://localhost/cb"]],
      [["javascript:alert(1)"]],
      [["not a url"]],
      [["http://localhost:3000/cb#frag"]],
      [[CLAUDE_CB, "ftp://x.example/cb"]],
      [[]],
      [undefined],
      [[42]],
    ])("rejects redirect_uris %j → 400 invalid_redirect_uri", async (uris) => {
      const res = await register(
        jsonPost("/api/mcp/oauth/register", { client_name: "X", redirect_uris: uris }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
      expect(fake.cols.get("mcp_clients")?.docs ?? []).toHaveLength(0);
    });

    it("rejects a body that is not JSON → 400", async () => {
      const res = await register(
        new Request("http://localhost/api/mcp/oauth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{nope",
        }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_client_metadata");
    });

    it("allows 20 registrations per IP per hour, then 429 slow_down", async () => {
      const body = { client_name: "Claude", redirect_uris: [CLAUDE_CB] };
      const ip = { "x-forwarded-for": "203.0.113.7, 10.0.0.1" };
      for (let i = 0; i < 20; i++) {
        expect((await register(jsonPost("/api/mcp/oauth/register", body, ip))).status).toBe(201);
      }
      const over = await register(jsonPost("/api/mcp/oauth/register", body, ip));
      expect(over.status).toBe(429);
      expect(await over.json()).toEqual({ error: "slow_down" });
      const other = { "x-forwarded-for": "198.51.100.1" };
      expect((await register(jsonPost("/api/mcp/oauth/register", body, other))).status).toBe(201);
    });
  });

  describe("authorize: GET shows the consent page", () => {
    it("never issues a code; renders client, redirect host and email, framing blocked", async () => {
      const clientId = await registerClaude();
      const res = await authorize(authorizeRequest(authorizeParams(clientId)));
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const html = await res.text();
      expect(html).toContain(
        "Claude wants to use the Atomic Site Platform as staff@atomiclabs.io. It will be able to read sites and create or delete articles on your behalf.",
      );
      expect(html).toContain("claude.ai");
      expect(html).toContain('value="allow"');
      expect(html).toContain('value="deny"');
      expect(html).toContain(`action="${authorizePath(authorizeParams(clientId)).replace(/&/g, "&amp;")}"`);
      expect(html).not.toMatch(/[?&]code=/);
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
      expect(fake.cols.get("mcp_oauth_consents")!.docs).toHaveLength(1);
      expect(JSON.stringify(fake.cols.get("mcp_oauth_consents")!.docs)).not.toContain(nonceFrom(html));
    });

    it("escapes the client name", async () => {
      const res0 = await register(
        jsonPost("/api/mcp/oauth/register", {
          client_name: '<script>alert("x")</script>',
          redirect_uris: [CLAUDE_CB],
        }),
      );
      const { client_id } = (await res0.json()) as { client_id: string };
      const html = await (await authorize(authorizeRequest(authorizeParams(client_id)))).text();
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");
    });

    it("missing code_challenge → 400", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      delete params.code_challenge;
      const res = await authorize(authorizeRequest(params));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    });

    it("code_challenge_method other than S256 → 400", async () => {
      const clientId = await registerClaude();
      const res = await authorize(
        authorizeRequest(authorizeParams(clientId, { code_challenge_method: "plain" })),
      );
      expect(res.status).toBe(400);
    });

    it("response_type other than code → 400", async () => {
      const clientId = await registerClaude();
      const res = await authorize(
        authorizeRequest(authorizeParams(clientId, { response_type: "token" })),
      );
      expect(res.status).toBe(400);
    });

    it("a redirect_uri not registered for the client → 400 and never redirects", async () => {
      const clientId = await registerClaude();
      const res = await authorize(
        authorizeRequest(authorizeParams(clientId, { redirect_uri: CLAUDE_COM_CB })),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    });

    it("a registered redirect_uri outside the allowlist → 400 (re-checked)", async () => {
      await fake.db.collection("mcp_clients").insertOne({
        client_id: "legacy",
        client_name: "Old",
        redirect_uris: ["https://evil.example.com/cb"],
      });
      const res = await authorize(
        authorizeRequest(authorizeParams("legacy", { redirect_uri: "https://evil.example.com/cb" })),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    });

    it("an unknown client → 400 and never redirects", async () => {
      const res = await authorize(authorizeRequest(authorizeParams("no-such-client")));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    });

    it("a session whose access is not allowed → 302 error=access_denied with state", async () => {
      resolveAccess.mockResolvedValue(DENIED);
      const clientId = await registerClaude();
      const res = await authorize(authorizeRequest(authorizeParams(clientId)));
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(CLAUDE_CB);
      expect(loc.searchParams.get("error")).toBe("access_denied");
      expect(loc.searchParams.get("state")).toBe("st-123");
      expect(loc.searchParams.get("code")).toBeNull();
    });

    it("no session → 302 to sign-in with this authorize request as callbackUrl", async () => {
      authMock.mockResolvedValue(null);
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const res = await authorize(authorizeRequest(params));
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(`${BASE}/auth/signin`);
      expect(loc.searchParams.get("callbackUrl")).toBe(authorizePath(params));
      expect(resolveAccess).not.toHaveBeenCalled();
    });

    it("a session without an email is treated as signed out", async () => {
      authMock.mockResolvedValue({ user: {} });
      const clientId = await registerClaude();
      const res = await authorize(authorizeRequest(authorizeParams(clientId)));
      const loc = new URL(res.headers.get("location")!);
      expect(loc.pathname).toBe("/auth/signin");
    });
  });

  describe("authorize: POST is the consent decision", () => {
    it("Allow with the page's nonce → 302 to redirect_uri?code=…&state=…", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      const res = await decide(params, { nonce, decision: "allow" });
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(CLAUDE_CB);
      expect(loc.searchParams.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(loc.searchParams.get("state")).toBe("st-123");
      const stored = fake.cols.get("mcp_auth_codes")!.docs[0]!;
      expect(stored.email).toBe("staff@atomiclabs.io");
      expect(stored.client_id).toBe(clientId);
      expect(stored.code_challenge).toBe(CHALLENGE);
    });

    it("keeps an existing query string on the redirect_uri", async () => {
      const cb = "http://localhost:6274/cb?x=1";
      const clientId = await registerClaude([cb]);
      const code = await getCode(clientId, { redirect_uri: cb });
      expect(code).toBeTruthy();
    });

    it("Deny → 302 error=access_denied with state, no code", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      const res = await decide(params, { nonce, decision: "deny" });
      expect(res.status).toBe(302);
      const loc = new URL(res.headers.get("location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(CLAUDE_CB);
      expect(loc.searchParams.get("error")).toBe("access_denied");
      expect(loc.searchParams.get("state")).toBe("st-123");
      expect(loc.searchParams.get("code")).toBeNull();
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
    });

    it("no nonce → 400", async () => {
      const clientId = await registerClaude();
      const res = await decide(authorizeParams(clientId), { decision: "allow" });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
    });

    it("a wrong nonce → 400", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      await consentNonce(params);
      const res = await decide(params, { nonce: "not-the-nonce", decision: "allow" });
      expect(res.status).toBe(400);
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
    });

    it("a reused nonce → 400", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      expect((await decide(params, { nonce, decision: "allow" })).status).toBe(302);
      const again = await decide(params, { nonce, decision: "allow" });
      expect(again.status).toBe(400);
      expect(fake.cols.get("mcp_auth_codes")!.docs).toHaveLength(1);
    });

    it("another person's nonce → 400", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      authMock.mockResolvedValue(BOSS);
      const res = await decide(params, { nonce, decision: "allow" });
      expect(res.status).toBe(400);
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
    });

    it("a nonce from different authorize parameters → 400", async () => {
      const clientId = await registerClaude();
      const nonce = await consentNonce(authorizeParams(clientId));
      const res = await decide(authorizeParams(clientId, { state: "other" }), {
        nonce,
        decision: "allow",
      });
      expect(res.status).toBe(400);
    });

    it("an expired nonce → 400", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const clientId = await registerClaude();
        const params = authorizeParams(clientId);
        const nonce = await consentNonce(params);
        vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1000);
        expect((await decide(params, { nonce, decision: "allow" })).status).toBe(400);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a missing or unknown decision → 400", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      expect((await decide(params, { nonce, decision: "maybe" })).status).toBe(400);
    });

    it("a POST without a session → 400, no code", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      authMock.mockResolvedValue(null);
      const res = await decide(params, { nonce, decision: "allow" });
      expect(res.status).toBe(400);
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
    });

    it("Allow by someone removed since the page loaded → access_denied", async () => {
      const clientId = await registerClaude();
      const params = authorizeParams(clientId);
      const nonce = await consentNonce(params);
      resolveAccess.mockResolvedValue(DENIED);
      const res = await decide(params, { nonce, decision: "allow" });
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
      expect(fake.cols.get("mcp_auth_codes")?.docs ?? []).toHaveLength(0);
    });

    it("a POST to an unregistered redirect_uri → 400 and never redirects", async () => {
      const clientId = await registerClaude();
      const res = await decide(authorizeParams(clientId, { redirect_uri: CLAUDE_COM_CB }), {
        nonce: "x",
        decision: "allow",
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    });
  });

  describe("token", () => {
    it("authorization_code with the right verifier → a Bearer token pair, no-store", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: CLAUDE_CB,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        access_token: expect.stringMatching(/^atl_at_/),
        refresh_token: expect.stringMatching(/^atl_rt_/),
        token_type: "Bearer",
        expires_in: 3600,
      });
      expect(await verifyBearer(body.access_token as string)).toEqual({
        email: "staff@atomiclabs.io",
        kind: "at",
      });
    });

    it("accepts a JSON body too", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const res = await token(
        jsonPost("/api/mcp/oauth/token", {
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: CLAUDE_CB,
        }),
      );
      expect(res.status).toBe(200);
    });

    it("a wrong verifier → 400 invalid_grant", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        code_verifier: `${VERIFIER}x`,
        client_id: clientId,
        redirect_uri: CLAUDE_CB,
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "invalid_grant" });
      expect(fake.cols.get("mcp_tokens")?.docs ?? []).toHaveLength(0);
    });

    it("a missing verifier → 400 invalid_grant", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: CLAUDE_CB,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_grant" });
    });

    it("a reused code → 400 invalid_grant", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const fields = {
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: CLAUDE_CB,
      };
      expect((await exchange(fields)).status).toBe(200);
      const again = await exchange(fields);
      expect(again.status).toBe(400);
      expect(await again.json()).toEqual({ error: "invalid_grant" });
    });

    it("a different redirect_uri than at authorize → 400 invalid_grant", async () => {
      const clientId = await registerClaude([CLAUDE_CB, CLAUDE_COM_CB]);
      const code = await getCode(clientId);
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        client_id: clientId,
        redirect_uri: CLAUDE_COM_CB,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_grant" });
      expect(fake.cols.get("mcp_tokens")?.docs ?? []).toHaveLength(0);
    });

    it("a different client_id than at authorize → 400 invalid_grant", async () => {
      const clientId = await registerClaude();
      const otherClient = await registerClaude();
      const code = await getCode(clientId);
      const res = await exchange({
        grant_type: "authorization_code",
        code,
        code_verifier: VERIFIER,
        client_id: otherClient,
        redirect_uri: CLAUDE_CB,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_grant" });
    });

    it("refresh_token rotates: new pair, old refresh token refused", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const first = (await (
        await exchange({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: CLAUDE_CB,
        })
      ).json()) as { refresh_token: string };

      const res = await exchange({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const next = (await res.json()) as Record<string, unknown>;
      expect(next.token_type).toBe("Bearer");
      expect(next.expires_in).toBe(3600);
      expect(next.refresh_token).not.toBe(first.refresh_token);

      const reuse = await exchange({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: clientId,
      });
      expect(reuse.status).toBe(400);
      expect(await reuse.json()).toEqual({ error: "invalid_grant" });
    });

    it("a refresh token from another client → 400 invalid_grant", async () => {
      const clientId = await registerClaude();
      const otherClient = await registerClaude();
      const code = await getCode(clientId);
      const first = (await (
        await exchange({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: CLAUDE_CB,
        })
      ).json()) as { refresh_token: string };
      const res = await exchange({
        grant_type: "refresh_token",
        refresh_token: first.refresh_token,
        client_id: otherClient,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_grant" });
    });

    it("an unknown grant_type → 400 unsupported_grant_type", async () => {
      const res = await exchange({ grant_type: "password", client_id: "x" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("unsupported_grant_type");
    });

    it("missing parameters → 400 invalid_request", async () => {
      const res = await exchange({ grant_type: "authorization_code" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    });

    it("never logs the code or the verifier on a bad exchange", async () => {
      const spies = [
        vi.spyOn(console, "log").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
        vi.spyOn(console, "error").mockImplementation(() => {}),
      ];
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      await exchange({
        grant_type: "authorization_code",
        code,
        code_verifier: `${VERIFIER}x`,
        client_id: clientId,
        redirect_uri: CLAUDE_CB,
      });
      const logged = JSON.stringify(spies.map((s) => s.mock.calls));
      expect(logged).not.toContain(code);
      expect(logged).not.toContain(VERIFIER);
    });

    it.each([
      ["consuming the code", "mcp_auth_codes", "findOneAndDelete"],
      ["issuing the tokens", "mcp_tokens", "insertMany"],
    ] as const)(
      "a store failure while %s → 500 server_error, and the error log holds no code or verifier",
      async (_label, collection, method) => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const clientId = await registerClaude();
        const code = await getCode(clientId);
        vi.spyOn(fake.db.collection(collection), method).mockRejectedValue(
          new Error("connection reset"),
        );
        const res = await exchange({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: CLAUDE_CB,
        });
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "server_error" });
        expect(errorSpy).toHaveBeenCalled();
        const logged = JSON.stringify(errorSpy.mock.calls);
        expect(logged).toContain("connection reset");
        expect(logged).not.toContain(code);
        expect(logged).not.toContain(VERIFIER);
      },
    );
  });

  describe("revoke", () => {
    it("revokes an access token (form body) → 200, token no longer works", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const pair = (await (
        await exchange({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: CLAUDE_CB,
        })
      ).json()) as { access_token: string; refresh_token: string };

      const res = await revoke(
        formPost("/api/mcp/oauth/revoke", { token: pair.access_token, client_id: clientId }),
      );
      expect(res.status).toBe(200);
      expect(await verifyBearer(pair.access_token)).toBeNull();

      const res2 = await revoke(
        jsonPost("/api/mcp/oauth/revoke", { token: pair.refresh_token, client_id: clientId }),
      );
      expect(res2.status).toBe(200);
      const refreshed = await exchange({
        grant_type: "refresh_token",
        refresh_token: pair.refresh_token,
        client_id: clientId,
      });
      expect(refreshed.status).toBe(400);
    });

    it("does not revoke another client's token", async () => {
      const clientId = await registerClaude();
      const code = await getCode(clientId);
      const pair = (await (
        await exchange({
          grant_type: "authorization_code",
          code,
          code_verifier: VERIFIER,
          client_id: clientId,
          redirect_uri: CLAUDE_CB,
        })
      ).json()) as { access_token: string };
      const res = await revoke(
        formPost("/api/mcp/oauth/revoke", { token: pair.access_token, client_id: "someone-else" }),
      );
      expect(res.status).toBe(200);
      expect(await verifyBearer(pair.access_token)).not.toBeNull();
    });

    it("an unknown or missing token → still 200", async () => {
      expect((await revoke(formPost("/api/mcp/oauth/revoke", { token: "atl_at_nope" }))).status).toBe(200);
      expect((await revoke(formPost("/api/mcp/oauth/revoke", {}))).status).toBe(200);
    });
  });
});
