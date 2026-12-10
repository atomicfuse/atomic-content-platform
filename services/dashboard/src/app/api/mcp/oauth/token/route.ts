import { consumeAuthCode, issueTokenPair, rotateRefreshToken } from "@/lib/mcp/tokens";
import type { TokenPair } from "@/lib/mcp/tokens";
import { errMessage, noStoreJson, oauthError, pkceMatches, readParams } from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function tokenResponse(pair: TokenPair): Response {
  return noStoreJson({
    access_token: pair.access_token,
    refresh_token: pair.refresh_token,
    token_type: "Bearer",
    expires_in: pair.expires_in,
  });
}

const invalidGrant = (): Response => oauthError("invalid_grant", 400);

async function authorizationCodeGrant(params: Record<string, string>): Promise<Response> {
  const { code, client_id: clientId, redirect_uri: redirectUri } = params;
  if (!code || !clientId || !redirectUri) {
    return oauthError("invalid_request", 400, "code, client_id and redirect_uri are required");
  }
  // Consumed first, so a failed exchange burns the code too.
  const stored = await consumeAuthCode(code);
  if (!stored) return invalidGrant();
  if (stored.clientId !== clientId) return invalidGrant();
  if (stored.redirectUri !== redirectUri) return invalidGrant();
  if (!pkceMatches(params.code_verifier ?? "", stored.codeChallenge)) return invalidGrant();
  return tokenResponse(await issueTokenPair(stored.email, clientId));
}

async function refreshTokenGrant(params: Record<string, string>): Promise<Response> {
  const { refresh_token: refreshToken, client_id: clientId } = params;
  if (!refreshToken || !clientId) {
    return oauthError("invalid_request", 400, "refresh_token and client_id are required");
  }
  const pair = await rotateRefreshToken(refreshToken, clientId);
  return pair ? tokenResponse(pair) : invalidGrant();
}

/**
 * OAuth 2.1 token endpoint for public clients (PKCE, no secret). Accepts
 * form-encoded or JSON bodies; `authorization_code` and `refresh_token`.
 */
export async function POST(req: Request): Promise<Response> {
  const params = await readParams(req);
  if (!params) return oauthError("invalid_request", 400, "Unreadable request body");
  const grantType = params.grant_type;
  try {
    if (grantType === "authorization_code") return await authorizationCodeGrant(params);
    if (grantType === "refresh_token") return await refreshTokenGrant(params);
  } catch (err) {
    console.error("[mcp-oauth] token failed:", errMessage(err));
    return oauthError("server_error", 500);
  }
  return grantType
    ? oauthError("unsupported_grant_type", 400)
    : oauthError("invalid_request", 400, "grant_type is required");
}
