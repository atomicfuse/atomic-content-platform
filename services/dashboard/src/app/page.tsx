import { getDashboardIndex as readDashboardIndex } from "@/lib/db/dashboard-index";
import type { DashboardIndex } from "@/types/dashboard";
import { headers } from "next/headers";
import { internalFetchJson } from "@/lib/internal-fetch";
import OpsDashboard from "@/components/ops/OpsDashboard";

/** No automatic revalidation — data refreshed only on user action. */
export const dynamic = "force-dynamic";

/** Read dashboard-index with a strict timeout so rate limits don't block the page. */
async function safeReadIndex(): Promise<DashboardIndex> {
  try {
    return await Promise.race([
      readDashboardIndex(),
      new Promise<DashboardIndex>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 5_000),
      ),
    ]);
  } catch {
    return { sites: [] };
  }
}

export default async function DashboardPage(): Promise<React.ReactElement> {
  const cookie = (await headers()).get("cookie");
  const [index, stats, checks, costs, attention, r2, review] = await Promise.all([
    safeReadIndex(),
    internalFetchJson("/api/site-stats", cookie),
    internalFetchJson("/api/site-checks", cookie),
    internalFetchJson("/api/site-costs", cookie),
    internalFetchJson("/api/attention", cookie),
    internalFetchJson("/api/r2-usage", cookie),
    internalFetchJson("/api/review?pageSize=1", cookie),
  ]);

  return (
    <OpsDashboard
      initialIndex={index.sites}
      initialStats={stats as never}
      initialChecks={checks as never}
      initialCosts={costs as never}
      initialAttention={attention as never}
      initialR2={r2 as never}
      initialReviewTotal={typeof review.total === "number" ? review.total : 0}
    />
  );
}
