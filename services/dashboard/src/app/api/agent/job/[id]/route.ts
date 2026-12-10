// services/dashboard/src/app/api/agent/job/[id]/route.ts
import { NextRequest, NextResponse } from "next/server";

import { loadJob } from "@/lib/pipeline-reads";

/**
 * GET /api/agent/job/[id]
 *
 * Proxies to content-pipeline's /job/:id endpoint for job status polling.
 * Used when the generate route returns 202 (job still running after 90s).
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  const { httpStatus, body } = await loadJob(id);
  return NextResponse.json(body, { status: httpStatus });
}
