/**
 * Session-free bodies of `src/actions/sites.ts` actions that server code also
 * calls (e.g. the MCP `delete_article` tool). Deliberately NOT a
 * `"use server"` file: every export of one becomes a public server action.
 * The actions wrap these with `requireRole(...)`; server callers with no
 * browser session call them directly.
 */
import { getDashboardIndex as readDashboardIndex } from "@/lib/db/dashboard-index";
import { deleteFileFromBranch } from "@/lib/github";
import { deleteKVEntry } from "@/lib/cloudflare";
import { getKvNamespaces } from "@/lib/constants";
import { revalidatePath } from "next/cache";
import { upsertArticleMeta } from "@/lib/db/articles";

/** Delete a single article from the staging branch.
 *  R2 images and production cleanup happen later in publishStagingToProduction
 *  so the live site never shows broken images. */
export async function deleteArticleFromStagingCore(
  domain: string,
  slug: string
): Promise<void> {
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site) throw new Error(`Site ${domain} not found in dashboard index`);
  if (!site.staging_branch) {
    throw new Error(`No staging branch found for ${domain}`);
  }

  // 1. Delete from staging branch in Git
  const filePath = `sites/${domain}/articles/${slug}.md`;
  await deleteFileFromBranch(filePath, site.staging_branch);
  // The commit above already starts sync-kv (its push touches sites/**); no extra trigger commit.

  // 2. Immediately delete the staging KV entry so the preview site reflects the deletion
  try {
    const kv = getKvNamespaces(domain);
    await deleteKVEntry(kv.staging, `article:${domain}:${slug}`, domain);
  } catch (err) {
    console.warn(`[sites] Failed to delete staging KV entry for ${domain}:${slug} (non-fatal):`, err);
  }

  // Mark as "deleted" in MongoDB so the dashboard shows the pending deletion
  await upsertArticleMeta(domain, slug, site.staging_branch, { status: "deleted" });

  revalidatePath(`/sites/${domain}`);
}
