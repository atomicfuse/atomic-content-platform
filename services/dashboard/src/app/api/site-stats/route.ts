// services/dashboard/src/app/api/site-stats/route.ts
//
// Primary data source: MongoDB via content-pipeline /site-stats.
// Git reads (dashboard-index, scheduler config) are best-effort with strict
// timeouts so the route works even when GitHub is rate-limited or unavailable.
import { NextResponse } from "next/server";

import { getTreeCacheCommitSha } from "@/lib/github";
import { loadAllSiteStats } from "@/lib/pipeline-reads";

/**
 * GET /api/site-stats
 *
 * Proxies content-pipeline `GET /site-stats` (MongoDB), then best-effort
 * merges dashboard-index (Git) and computes schedule.nextRun. The merge lives
 * in `loadAllSiteStats` (shared with the MCP read tools).
 */
export async function GET(): Promise<NextResponse> {
  const { sites, briefs } = await loadAllSiteStats();

  // Temporary diagnostic — remove after verifying tree cache fix
  const buzzBrief = briefs.get("buzzsoaps");
  const buzzSched = buzzBrief?.schedule as Record<string, unknown> | undefined;
  return NextResponse.json({
    sites,
    _debug: {
      treeSha: getTreeCacheCommitSha("main"),
      briefsLoaded: briefs.size,
      buzz_preferred_days: buzzSched?.preferred_days ?? "no-brief",
    },
  });
}
