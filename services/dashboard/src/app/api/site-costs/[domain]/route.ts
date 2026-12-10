// services/dashboard/src/app/api/site-costs/[domain]/route.ts
import { NextResponse } from "next/server";

import { loadSiteCosts, PipelineReadError } from "@/lib/pipeline-reads";

/**
 * GET /api/site-costs/[domain]
 *
 * Thin proxy to content-pipeline `GET /site-costs/:domain` (one site).
 *
 * Public route — the dashboard middleware excludes `/api/` from auth (landmine #35).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ domain: string }> },
): Promise<NextResponse> {
  const { domain } = await params;
  try {
    return NextResponse.json(await loadSiteCosts(domain));
  } catch (error) {
    if (error instanceof PipelineReadError) {
      return NextResponse.json({ status: "error", message: error.message }, { status: error.status });
    }
    throw error;
  }
}
