import { NextResponse } from "next/server";
import { requireAdmin, accessErrorResponse } from "@/lib/settings-access";
import { listAudit } from "@/lib/mcp/audit";

export const dynamic = "force-dynamic";

const LIMIT = 100;

/** Admin only: the last 100 MCP tool calls. Inputs are not returned. */
export async function GET(): Promise<NextResponse> {
  try {
    await requireAdmin();
    const rows = await listAudit({ limit: LIMIT });
    return NextResponse.json({
      rows: rows.map((r) => ({
        email: r.email,
        tool: r.tool,
        ok: r.ok,
        ...(r.error !== undefined ? { error: r.error } : {}),
        at: r.at,
      })),
    });
  } catch (err) {
    return accessErrorResponse(err);
  }
}
