import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { resolveAccess } from "@/lib/access";
import { verifyBearer } from "@/lib/mcp/tokens";
import { oauthBase } from "@/lib/mcp/oauth";
import { buildMcpServer } from "@/lib/mcp/server";
import type { McpCtx } from "@/lib/mcp/define-tool";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

if (!process.env.AUTH_URL && !process.env.NEXTAUTH_URL) {
  console.warn(
    "[mcp] neither AUTH_URL nor NEXTAUTH_URL is set; the 401 resource_metadata URL will be relative and clients can't discover sign-in.",
  );
}

/** Same base URL as the OAuth metadata (origin of AUTH_URL || NEXTAUTH_URL). */
function base(): string {
  return oauthBase();
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: "invalid_token" }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer resource_metadata="${base()}/.well-known/oauth-protected-resource"`,
    },
  });
}

function unavailable(): Response {
  return new Response(
    JSON.stringify({ error: "Sign-in check is temporarily unavailable, try again in a minute" }),
    { status: 503, headers: { "Content-Type": "application/json" } },
  );
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "Method not allowed" }), {
    status: 405,
    headers: { "Content-Type": "application/json", Allow: "POST" },
  });
}

function bearerFrom(req: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

/**
 * Stateless MCP endpoint. Every request re-checks the token and the person's
 * access, so someone removed from the list is cut off on their next call.
 */
export async function POST(req: Request): Promise<Response> {
  const raw = bearerFrom(req);
  if (!raw) return unauthorized();

  let ctx: McpCtx;
  try {
    const who = await verifyBearer(raw);
    if (!who) return unauthorized();
    const access = await resolveAccess(who.email);
    if (!access.allowed || !access.role) return unauthorized();
    ctx = { email: who.email, role: access.role };
  } catch (err) {
    console.error("[mcp] sign-in check failed:", err instanceof Error ? err.message : err);
    return unavailable();
  }

  const server = buildMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    // JSON mode resolves only once the full response is built, so closing is safe.
    await server.close();
  }
}

export async function GET(): Promise<Response> {
  return methodNotAllowed();
}

export async function DELETE(): Promise<Response> {
  return methodNotAllowed();
}
