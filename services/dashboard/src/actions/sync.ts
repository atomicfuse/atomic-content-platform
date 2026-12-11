"use server";

import { requireRole } from "@/lib/access";
import { listDomainsWithPagesInfo } from "@/lib/cloudflare";
import { updateDashboardIndexEntry, deleteDashboardIndexEntry } from "@/lib/db/dashboard-index";
import { getSiteConfig as readSiteConfig } from "@/lib/db/site-configs";
import { readDashboardIndexWithSha, writeIndexWithRetry } from "@/lib/github";
import { computeCorrectStatus } from "@/lib/site-status";
import { revalidatePath } from "next/cache";

interface SyncResult {
  totalDomains: number;
  newCount: number;
  domains: string[];
}

/**
 * Fetch domains from Cloudflare (Zones + Pages) and fix each site's status in
 * the dashboard index (and drop orphaned entries).
 *
 * The index is changed through `writeIndexWithRetry`: the status changes are
 * applied to a fresh read of dashboard-index.yaml from Git and written as a
 * compare-and-swap, so a site added or edited meanwhile (or present in Git but
 * not yet in MongoDB) is never overwritten. Sites added after the sync looked
 * at the list are left untouched until the next sync.
 */
export async function syncDomainsFromCloudflare(): Promise<SyncResult> {
  await requireRole("editor");
  // Get enriched domain info (zones cross-referenced with Pages projects)
  // Query both accounts for zones and merge
  const [assetsDomains, dev1Domains] = await Promise.all([
    listDomainsWithPagesInfo(),
    listDomainsWithPagesInfo("financenewsbase"),
  ]);
  const cfDomainSet = new Set([...assetsDomains, ...dev1Domains].map((d) => d.domain));

  // Which sites have a config, for every site in Git's current list. The
  // lookups are async, so they happen once, before the (synchronous) mutate.
  const { index: snapshot } = await readDashboardIndexWithSha();
  const hasConfig = new Map<string, boolean>();
  await Promise.all(
    snapshot.sites.map(async (site) => {
      hasConfig.set(site.domain, Boolean(await readSiteConfig(site.domain)));
    }),
  );

  const now = new Date().toISOString();
  // Filled by the attempt that is finally written (reset on every re-read).
  let changedSites: Array<{ domain: string; status: string }> = [];
  let removedDomains: string[] = [];

  await writeIndexWithRetry(
    (fresh) => {
      changedSites = [];
      removedDomains = [];
      const kept: typeof fresh.sites = [];
      for (const site of fresh.sites) {
        const siteHasConfig = hasConfig.get(site.domain);
        if (siteHasConfig === undefined) {
          // Added after we looked: not checked, so leave it as it is.
          kept.push(site);
          continue;
        }
        const correctStatus = computeCorrectStatus(site, cfDomainSet.has(site.domain), siteHasConfig);
        if (correctStatus === null) {
          // No CF zone, no config — orphaned entry, remove it
          removedDomains.push(site.domain);
          continue;
        }
        if (site.status !== correctStatus) {
          site.status = correctStatus;
          site.last_updated = now;
          changedSites.push({ domain: site.domain, status: correctStatus });
        }
        kept.push(site);
      }
      if (changedSites.length === 0 && removedDomains.length === 0) return null;
      fresh.sites = kept;
      return fresh;
    },
    () => `dashboard: sync ${changedSites.length} updated, ${removedDomains.length} removed`,
  );

  // Dual-write: mirror to MongoDB (soft-fail) — the dashboard reads the
  // index from Mongo under USE_MONGO_READS, so a git-only write leaves the
  // UI stale indefinitely.
  for (const changed of changedSites) {
    await updateDashboardIndexEntry(changed.domain, {
      status: changed.status,
      last_updated: now,
    });
  }
  for (const domain of removedDomains) {
    await deleteDashboardIndexEntry(domain);
  }

  revalidatePath("/");

  return {
    totalDomains: cfDomainSet.size,
    newCount: 0,
    domains: [],
  };
}
