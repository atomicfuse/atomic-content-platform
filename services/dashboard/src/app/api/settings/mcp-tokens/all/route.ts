import { NextRequest, NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/access";
import { revokeAllTokensFor } from "@/lib/mcp/tokens";
import { requireAdmin, accessErrorResponse } from "@/lib/settings-access";

export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Admin only (offboarding): revoke every MCP token one person holds, personal,
 * access and refresh. `DELETE /api/settings/mcp-tokens/all?email=<email>`.
 */
export async function DELETE(req: NextRequest): Promise<NextResponse> {
  try {
    const admin = await requireAdmin();
    const email = normalizeEmail(req.nextUrl.searchParams.get("email") ?? "");
    if (!EMAIL_RE.test(email)) {
      return NextResponse.json({ error: "Enter a valid email" }, { status: 400 });
    }
    const revoked = await revokeAllTokensFor(email);
    console.warn(`[mcp] ${admin.email} revoked all MCP tokens for ${email} (${revoked})`);
    return NextResponse.json({ ok: true, revoked });
  } catch (err) {
    return accessErrorResponse(err);
  }
}
