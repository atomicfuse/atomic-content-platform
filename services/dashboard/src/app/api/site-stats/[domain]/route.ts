// services/dashboard/src/app/api/site-stats/[domain]/route.ts
import { NextResponse } from "next/server";

import { loadSiteStats, PipelineReadError } from "@/lib/pipeline-reads";

/**
 * GET /api/site-stats/:domain
 *
 * Proxies content-pipeline `GET /site-stats/:domain` and enriches the single
 * site with recentArticles + schedule.nextRun. Public route (see /api/site-stats).
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ domain: string }> },
): Promise<NextResponse> {
  const { domain } = await params;
  try {
    return NextResponse.json({ site: await loadSiteStats(domain) });
  } catch (error) {
    if (error instanceof PipelineReadError) {
      return NextResponse.json({ status: "error", message: error.message }, { status: error.status });
    }
    throw error;
  }
}
