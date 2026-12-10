import { auth } from "@/lib/auth";
import { normalizeEmail, resolveAccess } from "@/lib/access";
import { publicOrigin } from "@/lib/auth-gate";
import { createAuthCode, getClient } from "@/lib/mcp/tokens";
import type { McpClient } from "@/lib/mcp/tokens";
import { authorizeParamsHash, consumeConsentNonce, createConsentNonce } from "@/lib/mcp/consent";
import {
  errMessage,
  isAllowedRedirectUri,
  isS256Challenge,
  oauthError,
  readParams,
} from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_SCOPE = "mcp";
const MAX_SCOPE_CHARS = 200;

interface ValidAuthorize {
  client: McpClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scope: string;
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store" },
  });
}

/** `redirectUri` with the given params added (its own query is kept). */
function withParams(redirectUri: string, params: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== null) url.searchParams.set(k, v);
  }
  return url.toString();
}

function accessDenied(v: ValidAuthorize): Response {
  return redirect(withParams(v.redirectUri, { error: "access_denied", state: v.state }));
}

/**
 * Checks shared by GET and POST. A bad client or redirect_uri is a 400 that
 * never redirects. The redirect_uri must be registered for the client AND
 * still on the allowlist (a client stored before the allowlist is refused).
 */
async function validate(p: URLSearchParams): Promise<ValidAuthorize | Response> {
  const clientId = p.get("client_id");
  const redirectUri = p.get("redirect_uri");
  if (!clientId) return oauthError("invalid_request", 400, "client_id is required");
  if (!redirectUri) return oauthError("invalid_request", 400, "redirect_uri is required");

  const client = await getClient(clientId);
  if (!client) return oauthError("invalid_client", 400, "Unknown client_id");
  if (!client.redirect_uris.includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
    return oauthError("invalid_request", 400, "redirect_uri is not allowed for this client");
  }

  if (p.get("response_type") !== "code") {
    return oauthError("unsupported_response_type", 400, "response_type must be code");
  }
  const codeChallenge = p.get("code_challenge");
  if (!codeChallenge || !isS256Challenge(codeChallenge)) {
    return oauthError("invalid_request", 400, "A valid code_challenge is required");
  }
  if (p.get("code_challenge_method") !== "S256") {
    return oauthError("invalid_request", 400, "code_challenge_method must be S256");
  }
  const scope = (p.get("scope") ?? "").trim().slice(0, MAX_SCOPE_CHARS) || DEFAULT_SCOPE;
  return { client, redirectUri, codeChallenge, state: p.get("state"), scope };
}

async function sessionEmail(): Promise<string | null> {
  const session = await auth();
  return session?.user?.email ?? null;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function consentPage(opts: {
  clientName: string;
  email: string;
  redirectHost: string;
  action: string;
  nonce: string;
}): Response {
  const e = escapeHtml;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access?</title>
<style>
:root { color-scheme: light dark; --bg: #f6f7f9; --card: #ffffff; --text: #111827; --muted: #6b7280; --border: #e5e7eb; --accent: #0e7490; }
@media (prefers-color-scheme: dark) { :root { --bg: #0b0f14; --card: #151b23; --text: #e5e7eb; --muted: #9ca3af; --border: #263040; --accent: #0e7490; } }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 16px; box-sizing: border-box; }
main { max-width: 440px; width: 100%; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 28px; box-sizing: border-box; }
h1 { font-size: 20px; margin: 0 0 16px; }
p { margin: 0 0 12px; }
.muted { color: var(--muted); font-size: 14px; margin-bottom: 4px; }
.host { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; word-break: break-all; margin-bottom: 24px; }
.actions { display: flex; gap: 12px; }
button { flex: 1; font: inherit; font-weight: 600; padding: 10px 16px; border-radius: 8px; cursor: pointer; border: 1px solid var(--border); background: transparent; color: var(--text); }
button.allow { background: var(--accent); border-color: var(--accent); color: #fff; }
</style>
</head>
<body>
<main>
<h1>Allow access?</h1>
<p>${e(opts.clientName)} wants to use the Atomic Site Platform as ${e(opts.email)}. It will be able to read sites and create or delete articles on your behalf.</p>
<p class="muted">After you choose, you go back to:</p>
<p class="host">${e(opts.redirectHost)}</p>
<form method="post" action="${e(opts.action)}">
<input type="hidden" name="nonce" value="${e(opts.nonce)}">
<div class="actions">
<button type="submit" name="decision" value="deny">Deny</button>
<button type="submit" name="decision" value="allow" class="allow">Allow</button>
</div>
</form>
</main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/**
 * OAuth 2.1 authorization endpoint, step 1 (code + PKCE S256). Never issues
 * a code. A signed-out person goes to sign-in and comes back here; a
 * signed-in person who is not on the access list is sent back with
 * `error=access_denied`; anyone else sees the consent page, whose Allow /
 * Deny buttons POST back to this same URL with a single-use nonce.
 */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  try {
    const v = await validate(url.searchParams);
    if (v instanceof Response) return v;

    const email = await sessionEmail();
    if (!email) {
      const origin = publicOrigin(
        { AUTH_URL: process.env.AUTH_URL, NEXTAUTH_URL: process.env.NEXTAUTH_URL },
        req.headers,
        url.origin,
      );
      const signin = new URL("/auth/signin", origin);
      signin.searchParams.set("callbackUrl", `${url.pathname}${url.search}`);
      return redirect(signin.toString());
    }

    const access = await resolveAccess(email);
    if (!access.allowed) return accessDenied(v);

    const normalized = normalizeEmail(email);
    const nonce = await createConsentNonce(normalized, authorizeParamsHash(url.searchParams));
    return consentPage({
      clientName: v.client.client_name,
      email: normalized,
      redirectHost: new URL(v.redirectUri).host,
      action: `${url.pathname}${url.search}`,
      nonce,
    });
  } catch (err) {
    console.error("[mcp-oauth] authorize failed:", errMessage(err));
    return oauthError("server_error", 500);
  }
}

/**
 * Step 2: the consent decision. Only this issues a code, and only with a
 * nonce from the consent page that belongs to the same person and the same
 * authorize parameters. Consent is never remembered.
 */
export async function POST(req: Request): Promise<Response> {
  const url = new URL(req.url);
  try {
    const v = await validate(url.searchParams);
    if (v instanceof Response) return v;

    const form = await readParams(req);
    const nonce = form?.nonce;
    const decision = form?.decision;
    if (!nonce) return oauthError("invalid_request", 400, "Missing consent nonce");
    if (decision !== "allow" && decision !== "deny") {
      return oauthError("invalid_request", 400, "decision must be allow or deny");
    }

    const email = await sessionEmail();
    if (!email) return oauthError("invalid_request", 400, "Sign in again and retry");
    const normalized = normalizeEmail(email);
    const valid = await consumeConsentNonce(
      nonce,
      normalized,
      authorizeParamsHash(url.searchParams),
    );
    if (!valid) {
      return oauthError("invalid_request", 400, "This consent page has expired; start again");
    }

    if (decision === "deny") return accessDenied(v);
    const access = await resolveAccess(email);
    if (!access.allowed) return accessDenied(v);

    const code = await createAuthCode({
      clientId: v.client.client_id,
      email: normalized,
      redirectUri: v.redirectUri,
      codeChallenge: v.codeChallenge,
      scope: v.scope,
    });
    return redirect(withParams(v.redirectUri, { code, state: v.state }));
  } catch (err) {
    console.error("[mcp-oauth] authorize failed:", errMessage(err));
    return oauthError("server_error", 500);
  }
}
