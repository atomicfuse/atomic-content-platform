import { revokeOAuthToken } from "@/lib/mcp/tokens";
import { errMessage, readParams } from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function ok(): Response {
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
}

/**
 * RFC 7009 token revocation. Always 200: an unknown, missing or already
 * revoked token is not an error, so the answer reveals nothing.
 */
export async function POST(req: Request): Promise<Response> {
  const params = await readParams(req);
  const token = params?.token;
  if (!token) return ok();
  try {
    await revokeOAuthToken(token, params.client_id || null);
  } catch (err) {
    console.error("[mcp-oauth] revoke failed:", errMessage(err));
  }
  return ok();
}
