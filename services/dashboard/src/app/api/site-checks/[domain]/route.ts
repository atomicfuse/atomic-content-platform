// services/dashboard/src/app/api/site-checks/[domain]/route.ts
import { NextResponse } from "next/server";

import { loadSiteChecks } from "@/lib/pipeline-reads";

/**
 * GET /api/site-checks/[domain]
 *
 * `domain` is the SITE FOLDER NAME (consistent with the rest of the dashboard).
 * Looks up the site's `custom_domain` from the dashboard index, fetches
 * sync/tracking from content-pipeline (by folder) and uptime/ssl/domain from
 * the Domains Dashboard (by custom domain, or n/a if staging-only). 404 if the
 * folder isn't in the index.
 *
 * Public route — middleware excludes `/api/` from auth (landmine #35).
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ domain: string }> },
): Promise<NextResponse> {
  const { domain } = await params;
  const merged = await loadSiteChecks(domain);
  if (!merged) {
    return NextResponse.json(
      { status: "error", message: `Site '${domain}' not found in index.` },
      { status: 404 },
    );
  }
  return NextResponse.json(merged);
}
