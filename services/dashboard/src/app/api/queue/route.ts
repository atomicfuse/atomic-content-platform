import { NextRequest, NextResponse } from "next/server";

import { loadQueueJobs } from "@/lib/pipeline-reads";

/**
 * GET /api/queue?status=completed,failed,active&limit=50
 *
 * Proxies to content-pipeline's /jobs endpoint for queue monitoring.
 * Always returns 200: `unavailable: true` in the body signals the queue isn't ready.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const status = req.nextUrl.searchParams.get("status") ?? "completed,failed,active";
  const limit = req.nextUrl.searchParams.get("limit") ?? "50";
  return NextResponse.json(await loadQueueJobs(status, limit));
}
