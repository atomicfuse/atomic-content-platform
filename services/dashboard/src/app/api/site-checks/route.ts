// services/dashboard/src/app/api/site-checks/route.ts
import { NextResponse } from "next/server";

import { loadAllSiteChecks, PipelineReadError } from "@/lib/pipeline-reads";

/**
 * GET /api/site-checks
 *
 * Merges the external Domains Dashboard (uptime/ssl/domain, keyed by custom
 * domain) with content-pipeline `/site-checks` (sync/tracking, keyed by site
 * folder name). The dashboard index is the authoritative site list.
 *
 * Failure isolation: each upstream is wrapped so one failure doesn't blank
 * everything. Always responds 200 as long as the dashboard index is readable.
 * The merge lives in `loadAllSiteChecks` (shared with the MCP read tools).
 *
 * Behind the login gate like every `/api/*` route (landmine #42): the home
 * page calls it with the visitor's cookie (`internalFetchJson`), and any
 * outside caller needs a service token (`DASHBOARD_SERVICE_TOKENS`).
 */
export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await loadAllSiteChecks());
  } catch (error) {
    if (error instanceof PipelineReadError) {
      return NextResponse.json({ status: "error", message: error.message }, { status: error.status });
    }
    throw error;
  }
}
