/**
 * Session-free publish path (staging → main + production cleanup), shared by
 * the `goLive` and `publishStagingToProduction` actions in
 * `src/actions/wizard.ts` and by server callers with no browser session
 * (`bulkPublishSite`, MCP tools). Deliberately NOT a `"use server"` file:
 * every export of one becomes a public server action.
 */
import { getDashboardIndex as readDashboardIndex } from "@/lib/db/dashboard-index";
import {
  copySiteTreeToMain,
  getBranchHeadSha,
  resetBranchToMainIfUnchanged,
} from "@/lib/github";
import { bulkDeleteKV, deleteR2Objects } from "@/lib/cloudflare";
import { getKvNamespaces, R2_BUCKET_PROD } from "@/lib/constants";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import { deleteArticlesMeta } from "@/lib/db/articles";

/**
 * Publish a single site's files from staging to main.
 *
 * Instead of merging the entire staging branch (which drags in stale
 * copies of OTHER sites' files), we copy only sites/{domain}/ from
 * the staging branch's tree to main using blob SHA references.
 */
/** Returns the slugs of articles that were deleted on staging (and now removed from main). */
async function mergeOrCopySiteToMain(
  domain: string,
  stagingBranch: string,
  commitMessage: string,
): Promise<string[]> {
  // Uses the Git Tree API: one recursive tree fetch to get all blob SHAs,
  // then creates a new commit on main referencing those SHAs directly.
  // This is O(1) reads instead of O(N) per-file reads, avoiding gateway
  // timeouts on sites with 100+ articles.
  return copySiteTreeToMain(domain, stagingBranch, commitMessage);
}

const PUBLISH_ATTEMPTS = 3;

/**
 * Copy staging → main, then point staging at main — without losing commits that land on staging
 * meanwhile (n8n hero-image callbacks keep arriving after generation). If staging moved during the
 * copy, copy again; if it keeps moving, leave it as is (its extra commits go out with the next
 * publish). Returns every deleted article slug seen across attempts, for the production cleanup.
 */
export async function publishSiteToMain(domain: string, stagingBranch: string, commitMessage: string): Promise<string[]> {
  const deleted = new Set<string>();
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
    const stagingSha = await getBranchHeadSha(stagingBranch);
    for (const slug of await mergeOrCopySiteToMain(domain, stagingBranch, commitMessage)) deleted.add(slug);
    if (await resetBranchToMainIfUnchanged(stagingBranch, stagingSha)) return [...deleted];
    console.warn(`[wizard] ${stagingBranch} changed during publish (attempt ${attempt}) — copying again`);
  }
  console.warn(`[wizard] ${stagingBranch} kept changing during publish — left as is; nothing lost, the next publish includes the rest`);
  return [...deleted];
}

/** Best-effort cleanup of deleted articles after publishing to production.
 *  Order: prod KV → MongoDB → R2 images (R2 last so the live site never
 *  shows broken images if an earlier step fails). */
export async function cleanupDeletedArticles(
  domain: string,
  deletedSlugs: string[],
  stagingBranch?: string,
): Promise<void> {
  if (deletedSlugs.length === 0) return;

  console.log(
    `[wizard] Cleaning up ${deletedSlugs.length} deleted articles for ${domain}`,
  );

  // Step 4: Delete from production KV (article stops being served)
  let prodKvOk = true;
  try {
    const kv = getKvNamespaces(domain);
    const kvKeys = deletedSlugs.map((slug) => `article:${domain}:${slug}`);
    await bulkDeleteKV(kv.prod, kvKeys, domain);
  } catch (err) {
    prodKvOk = false;
    console.warn(
      `[wizard] Failed to delete prod KV entries for ${domain}:`,
      err instanceof Error ? err.message : err,
    );
  }

  // If prod KV deletion failed the articles are still being served —
  // skip MongoDB + R2 to avoid broken images on the live site.
  if (!prodKvOk) return;

  // Step 5: Delete from MongoDB — both main and staging branch records (soft-fail)
  await deleteArticlesMeta(domain, deletedSlugs, "main");
  if (stagingBranch) {
    await deleteArticlesMeta(domain, deletedSlugs, stagingBranch);
  }

  // Step 6: Delete R2 images last
  try {
    const keys = deletedSlugs.map((s) => `${domain}/assets/images/${s}.webp`);
    await deleteR2Objects(R2_BUCKET_PROD, keys, domain);
  } catch (err) {
    console.warn(
      `[wizard] Failed to delete R2 images for ${domain}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Publish staged edits to production for an already-live/ready site.
 * Merges staging → main, then resets staging branch to main HEAD.
 */
export async function publishStagingToProductionCore(domain: string): Promise<void> {
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site) throw new Error(`Site ${domain} not found in dashboard index`);

  const stagingBranch = site.staging_branch;
  if (!stagingBranch) {
    throw new Error(`No staging branch found for ${domain}`);
  }

  // Step 3: Copy staging → main (additions + deletions via tree copy), then point staging at main
  // (clean slate for the next edit cycle) — never wiping commits that land on staging mid-publish.
  const deletedSlugs = await publishSiteToMain(
    domain,
    stagingBranch,
    `site(${domain}): publish staging edits to production`,
  );

  // Steps 4-6: Clean up deleted articles (prod KV → MongoDB → R2 images)
  await cleanupDeletedArticles(domain, deletedSlugs, stagingBranch);

  safeRevalidatePath("/");
  safeRevalidatePath(`/sites/${domain}`);
}
