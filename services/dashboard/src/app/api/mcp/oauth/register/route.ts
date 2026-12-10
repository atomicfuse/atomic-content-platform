import { registerClient } from "@/lib/mcp/tokens";
import {
  checkRegisterRate,
  clientIp,
  errMessage,
  isAllowedRedirectUri,
  noStoreJson,
  oauthError,
} from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_CHARS = 64 * 1024;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_CHARS = 100;
const DEFAULT_CLIENT_NAME = "MCP client";

/**
 * RFC 7591 dynamic client registration. Public clients only (no secret);
 * redirect URIs must be on the allowlist in `lib/mcp/oauth.ts` (Claude's
 * callbacks or loopback). 20 registrations per IP per hour.
 */
export async function POST(req: Request): Promise<Response> {
  if (!checkRegisterRate(clientIp(req.headers))) return oauthError("slow_down", 429);
  let meta: unknown;
  try {
    const text = await req.text();
    if (text.length > MAX_BODY_CHARS) throw new Error("body too large");
    meta = JSON.parse(text);
  } catch {
    return oauthError("invalid_client_metadata", 400, "Body must be a JSON object");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return oauthError("invalid_client_metadata", 400, "Body must be a JSON object");
  }
  const { client_name: rawName, redirect_uris: uris } = meta as Record<string, unknown>;

  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS ||
    !uris.every(isAllowedRedirectUri)
  ) {
    return oauthError(
      "invalid_redirect_uri",
      400,
      "redirect_uris must be Claude's connector callback or a loopback http URL",
    );
  }
  const redirect_uris = uris as string[];
  const client_name =
    typeof rawName === "string" && rawName.trim()
      ? rawName.trim().slice(0, MAX_CLIENT_NAME_CHARS)
      : DEFAULT_CLIENT_NAME;

  try {
    const { client_id } = await registerClient({ client_name, redirect_uris });
    return noStoreJson(
      {
        client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name,
        redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  } catch (err) {
    console.error("[mcp-oauth] register failed:", errMessage(err));
    return oauthError("server_error", 500);
  }
}
