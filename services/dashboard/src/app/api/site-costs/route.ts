// services/dashboard/src/app/api/site-costs/route.ts
import { NextResponse } from "next/server";

import { loadSiteCosts, PipelineReadError } from "@/lib/pipeline-reads";

/**
 * GET /api/site-costs
 *
 * Thin proxy to content-pipeline `GET /site-costs` (all sites).
 *
 * Public route — the dashboard middleware excludes `/api/` from auth (landmine #35).
 */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await loadSiteCosts());
  } catch (error) {
    if (error instanceof PipelineReadError) {
      return NextResponse.json({ status: "error", message: error.message }, { status: error.status });
    }
    throw error;
  }
}
