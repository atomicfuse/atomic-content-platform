import { requestBase } from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 9728 protected-resource metadata for the MCP endpoint. */
export async function GET(req: Request): Promise<Response> {
  const base = requestBase(req);
  return Response.json(
    { resource: `${base}/api/mcp`, authorization_servers: [base] },
    { headers: { "Access-Control-Allow-Origin": "*" } },
  );
}
