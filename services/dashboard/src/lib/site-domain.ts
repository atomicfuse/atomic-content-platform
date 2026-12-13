/**
 * Session-free domain and go-live paths: available zones, attach / detach a
 * custom domain, and go-live (staging → main). Shared by the actions in
 * `src/actions/wizard.ts` and by server callers with no browser session (MCP
 * tools). Deliberately NOT a `"use server"` file: every export of one becomes
 * a public server action. Callers check the role first.
 */
import { stringify as stringifyYaml } from "yaml";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import {
  getDashboardIndex as readDashboardIndex,
  updateDashboardIndexEntry,
} from "@/lib/db/dashboard-index";
import {
  getSiteConfig as readSiteConfigFromGit,
  upsertSiteConfig,
} from "@/lib/db/site-configs";
import {
  commitSiteFiles,
  updateSiteInIndex,
  writeIndexWithRetry,
} from "@/lib/github";
import {
  listZones,
  registerWorkerCustomDomain,
  deregisterWorkerCustomDomain,
  deleteConflictingDnsRecords,
  putKVEntry,
  deleteKVEntry,
  getKVEntry,
  listKVKeys,
  bulkPutKV,
} from "@/lib/cloudflare";
import { getKvNamespaces } from "@/lib/constants";
import type { DashboardIndex } from "@/types/dashboard";
import { enableEmailRouting, createEmailRoutingRule } from "@/lib/email-routing";
import { fetchBlacklistedDomains } from "@/lib/domains-dashboard";
import { readHiddenDomains } from "@/lib/hidden-domains";
import { cleanupDeletedArticles, publishSiteToMain } from "@/lib/publish-staging";
import { ensureExtraHostnames, type ExtraHostnamesReport } from "@/lib/extra-hostnames";

/**
 * Merge staging branch to main and update status to Ready.
 * The staging branch is KEPT (reset to main HEAD) so future edits
 * still go through the staging → preview → approve flow.
 */
export async function goLiveCore(domain: string): Promise<{ status: "Ready" | "Live" }> {
  // 1. Read dashboard index to get the site entry
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site) throw new Error(`Site ${domain} not found in dashboard index`);

  // 2. Get staging_branch and pages_project
  const stagingBranch = site.staging_branch;
  if (!stagingBranch) {
    throw new Error(`No staging branch found for ${domain}`);
  }

  // 3. Copy staging to main and point staging at main (kept for future edits) — safely:
  // commits that land on staging mid-publish are never wiped.
  const deletedSlugs = await publishSiteToMain(domain, stagingBranch, `site(${domain}): go live`);

  // 3b. Clean up any articles that were deleted on staging before go-live
  await cleanupDeletedArticles(domain, deletedSlugs, stagingBranch);

  // 5. Update index, KEEP staging_branch and preview_url. A site with a
  // custom domain attached is serving production traffic — publishing staged
  // edits must not demote it from Live back to Ready (that stranded sites on
  // "Ready" with no path back, since only attachCustomDomain sets Live).
  const postPublishStatus = site.custom_domain ? "Live" : "Ready";
  await updateSiteInIndex(domain, {
    status: postPublishStatus,
  });

  // Dual-write: mirror status to MongoDB (soft-fail)
  await updateDashboardIndexEntry(domain, { status: postPublishStatus });

  safeRevalidatePath("/");
  safeRevalidatePath(`/sites/${domain}`);

  return { status: postPublishStatus };
}

/** Fetch Cloudflare zones not already used as another site's custom_domain,
 *  not blacklisted, and not hidden in Settings → Domains. */
export async function getAvailableZonesCore(): Promise<
  Array<{ domain: string; zoneId: string }>
> {
  const [assetsZones, dev1Zones, index, blacklisted, hidden] = await Promise.all([
    listZones(),
    listZones("financenewsbase"), // any Dev1 domain triggers Dev1 creds
    readDashboardIndex(),
    fetchBlacklistedDomains(),
    readHiddenDomains().catch((err: unknown) => {
      console.warn("[wizard] could not read hidden domains — showing all:", err);
      return new Set<string>();
    }),
  ]);

  const usedCustomDomains = new Set(
    index.sites.map((s) => s.custom_domain).filter((d): d is string => Boolean(d)),
  );

  // Merge and dedupe by zone name
  const seen = new Set<string>();
  const allZones = [...assetsZones, ...dev1Zones].filter((z) => {
    if (seen.has(z.name)) return false;
    seen.add(z.name);
    return true;
  });

  return allZones
    .filter(
      (z) =>
        z.status === "active" &&
        !usedCustomDomains.has(z.name) &&
        !blacklisted.has(z.name) &&
        !hidden.has(z.name),
    )
    .map((z) => ({ domain: z.name, zoneId: z.id }));
}

/** Copy all KV entries for a site from staging to production KV.
 *  This includes site-config, article-index, individual articles, shared pages,
 *  and sync-status. The hostname entry (site:<hostname>) is NOT included — that's
 *  handled separately by attachCustomDomain. */
async function promoteSiteToProduction(siteId: string): Promise<number> {
  // Known single-key entries for this site
  const singleKeys = [
    `site-config:${siteId}`,
    `article-index:${siteId}`,
    `sync-status:${siteId}`,
  ];

  // Prefix-based entries (articles + shared pages)
  const kv = getKvNamespaces(siteId);
  const [articleKeys, sharedPageKeys] = await Promise.all([
    listKVKeys(kv.staging, `article:${siteId}:`, siteId),
    listKVKeys(kv.staging, `shared-page:${siteId}:`, siteId),
  ]);

  const allKeys = [...singleKeys, ...articleKeys, ...sharedPageKeys];

  // Read all values from staging KV in parallel (batched to avoid overwhelming the API)
  const BATCH_SIZE = 20;
  const entries: Array<{ key: string; value: string }> = [];

  for (let i = 0; i < allKeys.length; i += BATCH_SIZE) {
    const batch = allKeys.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (key) => {
        const value = await getKVEntry(kv.staging, key, siteId);
        return value ? { key, value } : null;
      }),
    );
    for (const r of results) {
      if (r) entries.push(r);
    }
  }

  if (entries.length === 0) {
    console.warn(`[promoteSiteToProduction] No KV entries found for siteId="${siteId}" in staging`);
    return 0;
  }

  // Bulk write to production KV
  await bulkPutKV(kv.prod, entries, siteId);
  console.log(`[promoteSiteToProduction] Copied ${entries.length} KV entries from staging to production for siteId="${siteId}"`);
  return entries.length;
}

/**
 * Patch config.domain in both KV namespaces and site.yaml so canonical URLs,
 * og:url, and Meta verification use the real custom domain instead of the
 * siteId folder name. Best-effort — failures are logged, not thrown.
 */
async function patchSiteConfigDomain(siteId: string, customDomain: string): Promise<void> {
  const configKey = `site-config:${siteId}`;

  // Patch KV in both namespaces
  const kv = getKvNamespaces(siteId);
  for (const ns of [kv.prod, kv.staging]) {
    try {
      const raw = await getKVEntry(ns, configKey, siteId);
      if (!raw) continue;
      const config = JSON.parse(raw) as Record<string, unknown>;
      config.domain = customDomain;
      await putKVEntry(ns, configKey, JSON.stringify(config), siteId);
    } catch (err) {
      console.warn(`[patchSiteConfigDomain] Failed to patch KV (${ns})`, err);
    }
  }

  // Update site.yaml on the staging branch so next seed-kv picks up the
  // correct domain. Reads the current file, updates the domain field, commits.
  const stagingBranch = `staging/${siteId}`;
  try {
    const siteConfig = await readSiteConfigFromGit(siteId, stagingBranch);
    if (siteConfig) {
      siteConfig.domain = customDomain;
      await commitSiteFiles(
        siteId,
        [{ path: `sites/${siteId}/site.yaml`, content: stringifyYaml(siteConfig) }],
        `dashboard: update domain to ${customDomain}`,
        stagingBranch,
      );
      // Dual-write: without this the next save reads the stale Mongo doc and
      // reverts site.yaml to the TLD-less siteId (see CLAUDE.md, "Mongo
      // Dual-Write After Git Mutations").
      await upsertSiteConfig(siteId, siteConfig);
    }
  } catch (err) {
    console.warn('[patchSiteConfigDomain] Failed to update site.yaml', err);
  }
}

export async function attachCustomDomainCore(
  domain: string,
  customDomain: string,
  zoneId: string,
): Promise<{ success: true; extras: ExtraHostnamesReport }> {
  // --- Step 1: Write to dashboard-index ---
  // EC-7: Read fresh (bypass 30s TTL cache) to minimise the race window
  // where two users attach the same custom domain concurrently.
  const index = await readDashboardIndex({ fresh: true });
  const site = index.sites.find((s) => s.domain === domain);
  if (!site) throw new Error(`Site ${domain} not found in dashboard index`);

  // EC-7: Check if another site already claims this custom domain.
  const domainClash = index.sites.find(
    (s) => s.domain !== domain && s.custom_domain === customDomain,
  );
  if (domainClash) {
    throw new Error(
      `Custom domain "${customDomain}" is already attached to site "${domainClash.domain}".`,
    );
  }

  // The Mongo-backed read above is for validation only; the index write
  // below reads Git fresh (with its SHA) and applies the attach to that.
  let resolvedZoneId = zoneId;
  let previousCustomDomain = site.custom_domain;
  let previousStatus = site.status;
  let previousZoneId = site.zone_id;
  let previousPendingDns = site.worker_pending_dns;

  // The attach as a change to a fresh index; re-applied on every retry.
  const applyAttach = (idx: DashboardIndex): void => {
    const target = idx.sites.find((s) => s.domain === domain);
    if (!target) throw new Error(`Site ${domain} not found in dashboard index`);
    // EC-7 again on the fresh read: a clash that appeared since the check above.
    const clash = idx.sites.find(
      (s) => s.domain !== domain && s.custom_domain === customDomain,
    );
    if (clash) {
      throw new Error(
        `Custom domain "${customDomain}" is already attached to site "${clash.domain}".`,
      );
    }
    // Dupe-merge: absorb zone_id from a placeholder entry matching the custom domain name.
    // If rollback is needed later, the spliced-out dupe is NOT restored — it will be
    // recreated on the next syncDomainsFromCloudflare() run. Never the site itself
    // (a site whose folder name equals the custom domain).
    resolvedZoneId = zoneId;
    const dupeIndex = idx.sites.findIndex(
      (s) => s.domain === customDomain && s.domain !== domain,
    );
    if (dupeIndex !== -1) {
      const dupe = idx.sites[dupeIndex]!;
      if (dupe.zone_id && !resolvedZoneId) resolvedZoneId = dupe.zone_id;
      idx.sites.splice(dupeIndex, 1);
    }
    previousCustomDomain = target.custom_domain;
    previousStatus = target.status;
    previousZoneId = target.zone_id;
    previousPendingDns = target.worker_pending_dns;
    target.custom_domain = customDomain;
    target.zone_id = resolvedZoneId;
    target.status = 'Live';
    target.worker_pending_dns = false;
    target.last_updated = new Date().toISOString();
  };

  // Revert git index AND the MongoDB mirror. The success path mirrors the
  // attach to Mongo before CF/KV work — a git-only rollback would leave the
  // UI permanently showing Live + an attached domain that never registered.
  const rollbackAttach = async (commitMessage: string): Promise<void> => {
    await writeIndexWithRetry(
      (idx) => {
        const target = idx.sites.find((s) => s.domain === domain);
        if (!target) return null;
        target.custom_domain = previousCustomDomain;
        target.status = previousStatus;
        target.zone_id = previousZoneId;
        target.worker_pending_dns = previousPendingDns;
        target.last_updated = new Date().toISOString();
        return idx;
      },
      commitMessage,
    );
    await updateDashboardIndexEntry(domain, {
      custom_domain: previousCustomDomain ?? null,
      status: previousStatus,
      zone_id: previousZoneId ?? null,
      worker_pending_dns: previousPendingDns ?? null,
    });
  };

  await writeIndexWithRetry(
    applyAttach,
    `dashboard: attach ${customDomain} to ${domain}`,
  );

  // Dual-write: mirror domain attachment to MongoDB (soft-fail)
  await updateDashboardIndexEntry(domain, {
    custom_domain: customDomain,
    zone_id: resolvedZoneId,
    status: "Live",
    worker_pending_dns: false,
  });

  // --- Step 2: Register custom domain on CF worker ---
  // If the zone already has A/AAAA/CNAME records for the hostname,
  // CF Custom Domain registration fails with "externally managed DNS records".
  // Auto-delete conflicting records and retry once before giving up.
  try {
    await registerWorkerCustomDomain(customDomain, resolvedZoneId, domain);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isExternalDns = message.includes('externally managed DNS');
    if (isExternalDns) {
      // Attempt auto-cleanup: delete conflicting A/AAAA/CNAME records and retry
      console.warn(
        `[attachCustomDomain] CF Custom Domain registration failed for ${customDomain} — ` +
        `zone has conflicting DNS records. Attempting auto-cleanup and retry…`,
      );
      try {
        const deleted = await deleteConflictingDnsRecords(resolvedZoneId, customDomain, domain);
        console.log(
          `[attachCustomDomain] Deleted ${deleted} conflicting DNS record(s) for ${customDomain}`,
        );
        await registerWorkerCustomDomain(customDomain, resolvedZoneId, domain);
        console.log(
          `[attachCustomDomain] CF Custom Domain registration succeeded for ${customDomain} after DNS cleanup`,
        );
      } catch (retryErr) {
        // Cleanup or retry failed — roll back
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        console.error('[attachCustomDomain] CF registration failed after DNS cleanup, rolling back index', retryErr);
        await rollbackAttach(`dashboard: rollback attach ${customDomain} from ${domain}`);
        throw new Error(
          `Failed to register ${customDomain} on Cloudflare after DNS cleanup: ${retryMsg}`,
        );
      }
    } else {
      // Unexpected error — roll back index write
      console.error('[attachCustomDomain] CF registration failed, rolling back index', err);
      await rollbackAttach(`dashboard: rollback attach ${customDomain} from ${domain}`);
      throw new Error(
        `Failed to register ${customDomain} on Cloudflare: ${message}`,
      );
    }
  }

  // --- Step 3: Seed KV hostname entry ---
  // key: site:<customDomain> → value: { siteId: domain }
  // domain is the dashboard-index domain field (site identifier, e.g. "coolnews-atl")
  //
  // EC-5: If KV seed fails, roll back CF registration + index so the domain
  // doesn't route to the Worker while KV has no site:<hostname> entry (→ 404).
  try {
    await putKVEntry(
      getKvNamespaces(domain).prod,
      `site:${customDomain.toLowerCase()}`,
      JSON.stringify({ siteId: domain }),
      domain,
    );
  } catch (kvErr) {
    console.error('[attachCustomDomain] KV seed failed, rolling back CF + index', kvErr);

    // Best-effort CF deregistration
    try {
      await deregisterWorkerCustomDomain(customDomain, domain);
    } catch (cfErr) {
      console.error(
        '[attachCustomDomain] CF deregistration also failed — may need manual cleanup in Cloudflare dashboard',
        cfErr,
      );
    }

    // Revert index (git + Mongo mirror)
    await rollbackAttach(
      `dashboard: rollback attach ${customDomain} from ${domain} (KV seed failed)`,
    );

    throw new Error(
      `KV seed failed for ${customDomain}. CF registration and index have been rolled back. ` +
      `Custom domain may need manual cleanup in Cloudflare dashboard.`,
    );
  }

  // --- Step 4: Promote site data from staging KV to production KV ---
  // Copies site-config, article-index, individual articles, shared pages, and
  // sync-status so the production worker can serve the site immediately.
  // Best-effort — the domain is already working for the hostname entry; a failed
  // promotion just means the config/articles aren't in prod KV yet (fixable by
  // re-running seed-kv manually).
  try {
    const count = await promoteSiteToProduction(domain);
    console.log(`[attachCustomDomain] Promoted ${count} KV entries to production for ${domain}`);
  } catch (err) {
    console.error('[attachCustomDomain] KV promotion failed (site hostname is registered but config may be missing in prod KV)', err);
  }

  // --- Step 4b: Patch config.domain to the real custom domain ---
  // site.yaml stores domain as the siteId (e.g. "financenewsbase") but canonical
  // URLs, og:url, and Meta verification need the real domain ("financenewsbase.com").
  // Patch KV in both namespaces + update site.yaml on the staging branch.
  try {
    await patchSiteConfigDomain(domain, customDomain);
    console.log(`[attachCustomDomain] Patched config.domain to "${customDomain}" in KV + site.yaml`);
  } catch (err) {
    console.error('[attachCustomDomain] config.domain patch failed (canonical URLs may use siteId instead of domain)', err);
  }

  // --- Step 5: Best-effort email routing ---
  if (resolvedZoneId) {
    try {
      await enableEmailRouting(resolvedZoneId, domain);
      await createEmailRoutingRule(resolvedZoneId, customDomain);
    } catch (err) {
      console.error('[attachCustomDomain] email routing setup failed', err);
    }
  }

  // --- Step 6: www. on the worker and en. on a cf-static-mkt Pages project ---
  // Each is skipped when it already exists (people may still add them by
  // hand). Never throws and never undoes the attach: what couldn't be done is
  // reported as a manual step.
  const extras = await ensureExtraHostnames(customDomain, resolvedZoneId, domain);

  safeRevalidatePath('/');
  safeRevalidatePath(`/sites/${domain}`);

  return { success: true, extras };
}

export async function detachCustomDomainCore(
  domain: string,
): Promise<{ success: true }> {
  // --- Step 1: Read current state ---
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site?.custom_domain) {
    throw new Error(`No custom domain to detach for ${domain}`);
  }
  const removedDomain = site.custom_domain;

  // --- Step 2: Write index FIRST (critical ordering) ---
  // If CF/KV cleanup fails later, the index is already correct.
  // Orphaned CF route + KV entry are harmless and self-healing.
  // The read above validates; the write applies the detach to a fresh Git read.
  await writeIndexWithRetry(
    (idx) => {
      const target = idx.sites.find((s) => s.domain === domain);
      if (!target) throw new Error(`Site ${domain} not found in dashboard index`);
      target.custom_domain = null;
      target.status = 'Ready';
      target.worker_pending_dns = true;
      target.last_updated = new Date().toISOString();
    },
    `dashboard: detach ${removedDomain} from ${domain}`,
  );

  // Dual-write: mirror domain detachment to MongoDB (soft-fail)
  await updateDashboardIndexEntry(domain, {
    custom_domain: null,
    status: "Ready",
    worker_pending_dns: true,
  });

  // --- Step 3: Deregister from CF worker (best-effort) ---
  try {
    await deregisterWorkerCustomDomain(removedDomain, domain);
  } catch (err) {
    console.warn('[detachCustomDomain] CF deregistration failed (will self-heal on next deploy)', err);
  }

  // --- Step 4: Delete KV hostname entry (best-effort) ---
  try {
    await deleteKVEntry(
      getKvNamespaces(domain).prod,
      `site:${removedDomain.toLowerCase()}`,
      domain,
    );
  } catch (err) {
    console.warn('[detachCustomDomain] KV delete failed (stale entry is harmless)', err);
  }

  // --- Step 5: Revert config.domain back to siteId (best-effort) ---
  try {
    await patchSiteConfigDomain(domain, domain);
    console.log(`[detachCustomDomain] Reverted config.domain to "${domain}" in KV + site.yaml`);
  } catch (err) {
    console.warn('[detachCustomDomain] config.domain revert failed', err);
  }

  safeRevalidatePath('/');
  safeRevalidatePath(`/sites/${domain}`);

  return { success: true };
}
