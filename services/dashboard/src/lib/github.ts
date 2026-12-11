import { Octokit } from "@octokit/rest";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type {
  DashboardIndex,
  DashboardSiteEntry,
  DeletedSiteEntry,
  HistoryEntry,
  ArticleEntry,
  ActivityEvent,
} from "@/types/dashboard";
import {
  NETWORK_REPO_OWNER,
  NETWORK_REPO_NAME,
  DASHBOARD_INDEX_PATH,
} from "@/lib/constants";

const RetryOctokit = Octokit.plugin(retry, throttling);

// ---------------------------------------------------------------------------
// Concurrency limiter — caps parallel async work (replaces unbounded
// Promise.allSettled on getBlob calls that trigger GitHub abuse detection).
// ---------------------------------------------------------------------------
function createLimiter(concurrency: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = (): void => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            if (queue.length > 0) queue.shift()!();
          });
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
}

/** Shared limiter for GitHub blob fetches — prevents secondary rate limits. */
const blobLimit = createLimiter(5);

// ---------------------------------------------------------------------------
// Octokit singleton
// ---------------------------------------------------------------------------
let _octokit: Octokit | null = null;

function getOctokit(): Octokit {
  if (_octokit) return _octokit;
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  _octokit = new RetryOctokit({
    auth: token,
    request: { timeout: 30_000 },
    retry: { retries: 3 },
    throttle: {
      onRateLimit: (retryAfter: number, options: Record<string, unknown>, _octo: unknown, retryCount: number): boolean => {
        console.warn(`[octokit] Rate limit hit for ${String(options.url)} — retry ${retryCount + 1} after ${retryAfter}s`);
        return retryCount < 2;
      },
      onSecondaryRateLimit: (retryAfter: number, options: Record<string, unknown>, _octo: unknown, retryCount: number): boolean => {
        console.warn(`[octokit] Secondary rate limit for ${String(options.url)} — retry ${retryCount + 1} after ${retryAfter}s`);
        return retryCount < 1;
      },
    },
  });
  return _octokit;
}

// ---------------------------------------------------------------------------
// Tree cache — single recursive tree fetch, shared across read helpers
// ---------------------------------------------------------------------------
interface TreeEntry {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
}

/** Refresh the tree cache every 5 minutes so pushed changes are picked up
 *  without requiring a full redeploy. Previously Infinity — caused stale
 *  reads when data was pushed after the process started. */
const TREE_CACHE_TTL = 5 * 60 * 1_000; // 5 minutes
/** Every staging branch is a full copy of the network repo (~8k entries, tens of MB once parsed), so the cache keeps
 *  only the most recently used branches. Unbounded, it grew with every site anyone opened and OOM-killed the
 *  dashboard (2026-12-07). Single files never go through the tree — see `fetchNetworkFileBase64`. */
export const TREE_CACHE_MAX = 10;
const treeCacheStore = new Map<string, { tree: TreeEntry[]; commitSha: string; expiresAt: number }>();

/** Number of branch trees currently held in memory (for tests and diagnostics). */
export function treeCacheSize(): number {
  return treeCacheStore.size;
}

async function getTreeCached(branch?: string): Promise<TreeEntry[]> {
  const ref = branch ?? "main";
  const cached = treeCacheStore.get(ref);
  if (cached) {
    // Drop it either way; a fresh entry is re-inserted so it becomes the most recently used.
    treeCacheStore.delete(ref);
    if (Date.now() < cached.expiresAt) {
      treeCacheStore.set(ref, cached);
      return cached.tree;
    }
  }

  const octokit = getOctokit();
  const { data: refData } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${ref}`,
  });
  const { data: tree } = await octokit.git.getTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    tree_sha: refData.object.sha,
    recursive: "true",
  });

  if (tree.truncated) {
    console.warn(`[github] Tree for ${ref} is truncated`);
    throw new Error(`Tree truncated for ${ref}`);
  }

  // Concurrent misses for the same branch can both land here; delete first so the size check stays honest.
  treeCacheStore.delete(ref);
  while (treeCacheStore.size >= TREE_CACHE_MAX) {
    const oldest = treeCacheStore.keys().next().value;
    if (oldest === undefined) break;
    treeCacheStore.delete(oldest);
  }
  treeCacheStore.set(ref, { tree: tree.tree, commitSha: refData.object.sha, expiresAt: Date.now() + TREE_CACHE_TTL });
  return tree.tree;
}

/**
 * Base64 content of one network-repo file, read by path (one small request) — never through the branch tree.
 * Returns null when the file, the path or the branch doesn't exist. Files over 1 MB come back from the
 * contents API without content, so those are fetched as a blob by their sha.
 */
async function fetchNetworkFileBase64(path: string, branch?: string): Promise<string | null> {
  const octokit = getOctokit();
  let data: unknown;
  try {
    ({ data } = await octokit.repos.getContent({
      owner: NETWORK_REPO_OWNER,
      repo: NETWORK_REPO_NAME,
      path,
      ref: branch ?? "main",
    }));
  } catch (error: unknown) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
  // An array means `path` is a directory.
  if (Array.isArray(data)) return null;
  const file = data as { type?: string; content?: string; sha?: string };
  if (file.type !== "file" || !file.sha) return null;
  if (file.content) return file.content.replace(/\n/g, "");

  const { data: blob } = await octokit.git.getBlob({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    file_sha: file.sha,
  });
  return blob.content.replace(/\n/g, "");
}

/** Return the commit SHA the tree cache is using for a given branch. */
export function getTreeCacheCommitSha(branch?: string): string | null {
  const ref = branch ?? "main";
  return treeCacheStore.get(ref)?.commitSha ?? null;
}

export function invalidateTreeCache(branch?: string): void {
  if (branch) {
    treeCacheStore.delete(branch);
  } else {
    treeCacheStore.clear();
  }
}

/** Read and parse dashboard-index.yaml from the network repo.
 *  Pass `fresh: true` to bypass the tree cache and fetch directly via the
 *  Contents API. Use before uniqueness checks or after mutations where the
 *  tree cache may still hold a stale SHA.
 *
 *  NOTE: This function is the Git-read fallback for the DB helper
 *  (`db/dashboard-index.ts`). In normal operation, reads go through MongoDB.
 */
export async function readDashboardIndex(
  opts?: { fresh?: boolean },
): Promise<DashboardIndex> {
  const octokit = getOctokit();
  try {
    let content: string;

    if (opts?.fresh) {
      // Direct Content API fetch — bypasses tree cache entirely.
      const { data } = await octokit.repos.getContent({
        owner: NETWORK_REPO_OWNER,
        repo: NETWORK_REPO_NAME,
        path: DASHBOARD_INDEX_PATH,
        ref: "main",
      });
      if (Array.isArray(data) || !("content" in data)) {
        return { sites: [], deleted: [] };
      }
      content = decodeIndexFile(data);
    } else {
      // Standard path: tree + blob
      const tree = await getTreeCached();
      const entry = tree.find((f) => f.path === DASHBOARD_INDEX_PATH && f.type === "blob");
      if (!entry?.sha) {
        return { sites: [], deleted: [] };
      }
      const { data: blobData } = await octokit.git.getBlob({
        owner: NETWORK_REPO_OWNER,
        repo: NETWORK_REPO_NAME,
        file_sha: entry.sha,
      });
      content = Buffer.from(blobData.content, "base64").toString("utf-8");
    }
    return parseDashboardIndex(content);
  } catch (error: unknown) {
    if (isNotFoundError(error)) {
      return { sites: [], deleted: [] };
    }
    throw error;
  }
}

/**
 * Decode dashboard-index.yaml from a Contents API response. Over 1 MB the API
 * returns `encoding: "none"` and no content; treating that as an empty index
 * would make the next read-modify-write wipe it, so fail loudly instead.
 */
function decodeIndexFile(data: { content?: string; encoding?: string; size?: number }): string {
  if (data.encoding === "none" || (!data.content && data.size !== 0)) {
    throw new Error(
      `${DASHBOARD_INDEX_PATH} could not be read through the Contents API ` +
      `(encoding "${data.encoding ?? "?"}", ${data.size ?? "?"} bytes — over the 1 MB limit?). ` +
      "Refusing to continue, since writing it back would wipe the index.",
    );
  }
  return Buffer.from(data.content ?? "", "base64").toString("utf-8");
}

/** Parse dashboard-index.yaml text, backfilling fields older entries lack. */
function parseDashboardIndex(content: string): DashboardIndex {
  const parsed = parseYaml(content) as DashboardIndex | null;
  if (!parsed) return { sites: [], deleted: [] };
  // Backfill new fields for entries written before pages_project/zone_id existed
  parsed.sites = parsed.sites.map((s) => {
    const partial = s as Partial<DashboardSiteEntry>;
    let pagesSubdomain = partial.pages_subdomain ?? null;
    if (!pagesSubdomain && partial.preview_url) {
      const m = partial.preview_url.match(/\.([^.]+)\.pages\.dev/);
      if (m) pagesSubdomain = m[1]!;
    }
    return {
      ...s,
      pages_project: partial.pages_project ?? null,
      pages_subdomain: pagesSubdomain,
      zone_id: partial.zone_id ?? null,
      staging_branch: partial.staging_branch ?? null,
      preview_url: partial.preview_url ?? null,
      saved_previews: partial.saved_previews ?? null,
      custom_domain: partial.custom_domain ?? null,
    };
  });
  parsed.deleted = parsed.deleted ?? [];
  return parsed;
}

/** Read dashboard-index.yaml fresh (Contents API, main) together with the
 *  blob SHA of the version read. Pass that SHA to `writeDashboardIndex` as
 *  `expectedSha` for a compare-and-swap write: GitHub rejects it (409) if
 *  anyone committed the file since. `sha` is "" when the file doesn't exist. */
export async function readDashboardIndexWithSha(): Promise<{ index: DashboardIndex; sha: string }> {
  const octokit = getOctokit();
  try {
    const { data } = await octokit.repos.getContent({
      owner: NETWORK_REPO_OWNER,
      repo: NETWORK_REPO_NAME,
      path: DASHBOARD_INDEX_PATH,
      ref: "main",
    });
    if (Array.isArray(data) || !("content" in data)) {
      return { index: { sites: [], deleted: [] }, sha: "" };
    }
    const content = decodeIndexFile(data);
    return { index: parseDashboardIndex(content), sha: data.sha };
  } catch (error: unknown) {
    if (isNotFoundError(error)) {
      return { index: { sites: [], deleted: [] }, sha: "" };
    }
    throw error;
  }
}

/** Write dashboard-index.yaml to the network repo.
 *  With `expectedSha` (from `readDashboardIndexWithSha`) the write is a
 *  compare-and-swap against that version ("" = create the file); without it
 *  the SHA comes from the tree cache (last-writer-wins — prefer
 *  `writeIndexWithRetry` for read-modify-write). */
export async function writeDashboardIndex(
  index: DashboardIndex,
  message: string,
  expectedSha?: string,
): Promise<void> {
  const octokit = getOctokit();
  const yamlContent = stringifyYaml(index, { lineWidth: 0 });

  let sha: string | undefined;
  if (expectedSha !== undefined) {
    sha = expectedSha || undefined;
  } else {
    try {
      const tree = await getTreeCached();
      const entry = tree.find((f) => f.path === DASHBOARD_INDEX_PATH && f.type === "blob");
      sha = entry?.sha;
    } catch {
      // File doesn't exist yet
    }
  }

  await octokit.repos.createOrUpdateFileContents({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    path: DASHBOARD_INDEX_PATH,
    message,
    content: Buffer.from(yamlContent).toString("base64"),
    sha,
    // A compare-and-swap conflict (409) must reach writeIndexWithRetry at once:
    // plugin-retry would otherwise retry it 3× (1 s + 4 s + 9 s) per attempt
    // and push a request past the ~60 s gateway limit.
    ...(expectedSha !== undefined ? { request: { retries: 0 } } : {}),
  });

  // Invalidate tree cache AFTER the write succeeds so subsequent reads
  // pick up the new SHA.
  invalidateTreeCache();
}

/** Update a single site entry in the dashboard index.
 *  Retries automatically on SHA conflicts (409/422) caused by concurrent
 *  writes to dashboard-index.yaml — e.g. rapid inline company edits. */
export async function updateSiteInIndex(
  domain: string,
  updates: Partial<DashboardSiteEntry>
): Promise<DashboardIndex> {
  return writeIndexWithRetry((index) => {
    const siteIndex = index.sites.findIndex((s) => s.domain === domain);
    if (siteIndex === -1) {
      throw new Error(`Site ${domain} not found in dashboard index`);
    }
    index.sites[siteIndex] = {
      ...index.sites[siteIndex]!,
      ...updates,
      last_updated: new Date().toISOString(),
    };
  }, `dashboard: update ${domain}`);
}

const INDEX_WRITE_MAX_RETRIES = 4;

/**
 * Optimistic read-modify-write of dashboard-index.yaml. Each attempt reads the
 * index fresh with its SHA, applies `mutate` to that fresh copy and writes it
 * as a compare-and-swap against the SHA read. On a conflict (409/422 —
 * someone committed the file in between) or a transient GitHub error (status
 * ≥ 500, or none: a network error) it re-reads and re-applies, up to 4
 * retries with a 200 ms × attempt backoff, so concurrent writers (two people,
 * two replicas) never drop each other's changes.
 *
 * `mutate` edits the fresh index in place (or returns a replacement); it may
 * throw to abort, and returns `null` when there is nothing to write (the
 * fresh index is returned as is). `message` may be a function, evaluated
 * after `mutate`, for messages that depend on the change. Returns the index
 * written.
 */
export async function writeIndexWithRetry(
  mutate: (fresh: DashboardIndex) => DashboardIndex | void | null,
  message: string | (() => string),
): Promise<DashboardIndex> {
  for (let attempt = 0; attempt <= INDEX_WRITE_MAX_RETRIES; attempt++) {
    const { index: fresh, sha } = await readDashboardIndexWithSha();
    const result = mutate(fresh);
    if (result === null) return fresh;
    const next = result ?? fresh;
    try {
      await writeDashboardIndex(next, typeof message === "function" ? message() : message, sha);
      return next;
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      // 409/422: SHA conflict — another write landed first. ≥ 500 or no
      // status (network error, timeout): transient GitHub failure, since the
      // CAS PUT runs with plugin-retry off. Either way re-read and re-apply:
      // every mutator is idempotent on a fresh read, so a 5xx PUT that
      // actually landed is re-applied harmlessly.
      const retryable =
        status === 409 || status === 422 || status === undefined || status >= 500;
      if (retryable && attempt < INDEX_WRITE_MAX_RETRIES) {
        const delay = 200 * (attempt + 1);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      throw err;
    }
  }
  // Unreachable, but satisfies TS return type.
  throw new Error(`Failed to write the dashboard index after ${INDEX_WRITE_MAX_RETRIES} retries`);
}

/*
 * The trash / restore / permanent-delete / rename writers below go through
 * `writeIndexWithRetry`, so a change committed by someone else between their
 * read and their write is never overwritten. Each one throws when the site
 * isn't where it should be on the FIRST read; on a re-read (after a conflict or
 * a 5xx whose write may have landed) the same finding means the change is
 * already in place, so it ends quietly instead.
 */

/** Move a site from the active list to the deleted (trash) list. */
export async function removeSiteFromIndex(
  domain: string
): Promise<DashboardIndex> {
  let firstAttempt = true;
  const deletedAt = new Date().toISOString();
  return writeIndexWithRetry((index) => {
    const isFirst = firstAttempt;
    firstAttempt = false;
    const siteIndex = index.sites.findIndex((s) => s.domain === domain);
    if (siteIndex === -1) {
      if (isFirst) throw new Error(`Site ${domain} not found in dashboard index`);
      return null;
    }
    const [removed] = index.sites.splice(siteIndex, 1);
    const deletedEntry: DeletedSiteEntry = { ...removed!, deleted_at: deletedAt };
    index.deleted = index.deleted ?? [];
    index.deleted.push(deletedEntry);
    return index;
  }, `dashboard: move ${domain} to trash`);
}

/** Restore a site from trash back to the active list. Re-detects status based on Git state. */
export async function restoreSiteInIndex(
  domain: string
): Promise<DashboardIndex> {
  const { index: snapshot } = await readDashboardIndexWithSha();
  const inTrash = (snapshot.deleted ?? []).find((s) => s.domain === domain);
  if (!inTrash) {
    throw new Error(`Site ${domain} not found in trash`);
  }

  // Re-detect status: check if site.yaml exists on staging branch first
  // (soft delete preserves staging but removes main), then fall back to main.
  // Done once, before the write: the lookups are async and the mutate isn't.
  const stagingBranch = inTrash.staging_branch ?? `staging/${domain}`;
  const stagingConfig = await readSiteConfig(domain, stagingBranch);
  let newStatus: DashboardSiteEntry["status"] | null = null; // null = keep the entry's own status
  if (stagingConfig) {
    // Staging branch has config — site is restorable
    newStatus = "Staging";
  } else {
    // Check main as fallback
    const mainConfig = await readSiteConfig(domain);
    if (!mainConfig) {
      newStatus = "Staging";
    }
  }

  const restoredAt = new Date().toISOString();
  return writeIndexWithRetry((index) => {
    index.deleted = index.deleted ?? [];
    const trashIndex = index.deleted.findIndex((s) => s.domain === domain);
    if (trashIndex === -1) {
      // Gone from the trash since our first read: restored already (by our own
      // earlier write or by someone else), or deleted for good — nothing to do.
      return null;
    }
    const [restored] = index.deleted.splice(trashIndex, 1);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { deleted_at, ...siteEntry } = restored!;
    index.sites.push({
      ...siteEntry,
      status: newStatus ?? siteEntry.status,
      last_updated: restoredAt,
    });
    return index;
  }, `dashboard: restore ${domain} from trash`);
}

/** Permanently remove a site from trash (does NOT delete Git files). */
export async function permanentlyRemoveFromTrash(
  domain: string
): Promise<DashboardIndex> {
  let firstAttempt = true;
  const deletedAt = new Date().toISOString();
  return writeIndexWithRetry((index) => {
    const isFirst = firstAttempt;
    firstAttempt = false;
    index.deleted = index.deleted ?? [];
    const trashIndex = index.deleted.findIndex((s) => s.domain === domain);
    if (trashIndex === -1) {
      if (isFirst) throw new Error(`Site ${domain} not found in trash`);
      return null;
    }
    const [removed] = index.deleted.splice(trashIndex, 1);

    // Record in history for audit trail
    index.history = index.history ?? [];
    const historyEntry: HistoryEntry = {
      domain: removed!.domain,
      custom_domain: removed!.custom_domain,
      company: removed!.company,
      vertical: removed!.vertical,
      permanently_deleted_at: deletedAt,
    };
    index.history.push(historyEntry);
    return index;
  }, `dashboard: permanently delete ${domain}`);
}

/** Rename a site's entry (domain + staging branch) in the dashboard index.
 *  Does nothing when `oldDomain` isn't in the list. */
export async function renameSiteInIndex(
  oldDomain: string,
  newDomain: string,
  newStagingBranch: string,
): Promise<DashboardIndex> {
  const renamedAt = new Date().toISOString();
  return writeIndexWithRetry((index) => {
    const idx = index.sites.findIndex((s) => s.domain === oldDomain);
    if (idx === -1) return null;
    index.sites[idx] = {
      ...index.sites[idx]!,
      domain: newDomain,
      staging_branch: newStagingBranch,
      last_updated: renamedAt,
    };
    return index;
  }, `dashboard: rename ${oldDomain} → ${newDomain}`);
}

/** Delete site files (site.yaml, articles, assets) AND shared-page override
 *  files (overrides/<domain>/) from the Git repo in a single atomic commit.
 *  No-op if neither directory exists. */
export async function deleteSiteFilesFromRepo(domain: string): Promise<void> {
  const octokit = getOctokit();
  const tree = await getTreeCached();

  const files: Array<{ path: string; sha: string }> = [];
  for (const prefix of [`sites/${domain}/`, `overrides/${domain}/`]) {
    for (const entry of tree) {
      if (entry.path?.startsWith(prefix) && entry.type === "blob" && entry.sha) {
        files.push({ path: entry.path, sha: entry.sha });
      }
    }
  }

  if (files.length === 0) return;

  // Use Git Data API to delete all files in a single commit
  const branch = "main";
  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const latestCommitSha = ref.object.sha;

  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: latestCommitSha,
  });

  // Create tree entries that delete each file (sha: null)
  const treeItems = files.map((f) => ({
    path: f.path,
    mode: "100644" as const,
    type: "blob" as const,
    sha: null as unknown as string, // null sha = delete file
  }));

  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: commit.tree.sha,
    tree: treeItems,
  });

  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message: `site(${domain}): delete all site files and overrides`,
    tree: newTree.sha,
    parents: [latestCommitSha],
  });

  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
}

/** Delete a single file from a specific branch using the Git Data API. */
export async function deleteFileFromBranch(
  filePath: string,
  branch: string
): Promise<void> {
  const octokit = getOctokit();

  // Get the latest commit on the branch
  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const latestCommitSha = ref.object.sha;

  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: latestCommitSha,
  });

  // Create a tree that deletes the file (sha: null)
  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: commit.tree.sha,
    tree: [
      {
        path: filePath,
        mode: "100644" as const,
        type: "blob" as const,
        sha: null as unknown as string,
      },
    ],
  });

  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message: `delete ${filePath}`,
    tree: newTree.sha,
    parents: [latestCommitSha],
  });

  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
}

/** Delete multiple files from a branch in a single atomic commit. */
export async function deleteFilesFromBranch(
  filePaths: string[],
  branch: string
): Promise<void> {
  const octokit = getOctokit();

  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const latestCommitSha = ref.object.sha;

  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: latestCommitSha,
  });

  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: commit.tree.sha,
    tree: filePaths.map((path) => ({
      path,
      mode: "100644" as const,
      type: "blob" as const,
      sha: null as unknown as string,
    })),
  });

  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message: `delete ${filePaths.length} files`,
    tree: newTree.sha,
    parents: [latestCommitSha],
  });

  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
}

/** Add multiple new sites to the dashboard index (skipping domains already
 *  there). Goes through `writeIndexWithRetry`, so two site creations at once
 *  (two people or two replicas) never drop each other. */
export async function addSitesToIndex(
  entries: DashboardSiteEntry[]
): Promise<DashboardIndex> {
  let added = 0;
  return writeIndexWithRetry(
    (index) => {
      const existingDomains = new Set(index.sites.map((s) => s.domain));
      const newEntries = entries.filter((e) => !existingDomains.has(e.domain));
      if (newEntries.length === 0) return null;
      index.sites.push(...newEntries);
      added = newEntries.length;
      return index;
    },
    () => `dashboard: sync ${added} domains from Cloudflare`,
  );
}

/** Read raw file content from the network repo (or a specified repo). */
export async function readFileContent(
  path: string,
  branch?: string,
  repo?: { owner: string; name: string },
): Promise<string | null> {
  if (repo) {
    // Custom repo — can't use tree cache
    const octokit = getOctokit();
    try {
      const { data } = await octokit.repos.getContent({
        owner: repo.owner,
        repo: repo.name,
        path,
        ...(branch ? { ref: branch } : {}),
      });
      if ("content" in data && data.content) {
        return Buffer.from(data.content, "base64").toString("utf-8");
      }
      return null;
    } catch (error: unknown) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }

  const base64 = await fetchNetworkFileBase64(path, branch);
  return base64 === null ? null : Buffer.from(base64, "base64").toString("utf-8");
}

/** Read raw base64 content of a file (for binary assets like images). */
export async function readFileBase64(
  path: string,
  branch?: string,
): Promise<string | null> {
  return fetchNetworkFileBase64(path, branch);
}

/** Read a site's config YAML from the network repo.
 *  NOTE: This is the Git-read fallback for the DB helper
 *  (`db/site-configs.ts`). In normal operation, reads go through MongoDB. */
export async function readSiteConfig(
  domain: string,
  branch?: string
): Promise<Record<string, unknown> | null> {
  const content = await readFileContent(`sites/${domain}/site.yaml`, branch);
  return content === null ? null : (parseYaml(content) as Record<string, unknown>);
}

/** Count articles for a site — lightweight: uses the tree cache.
 *  NOTE: Git-read fallback for `db/articles.ts`. */
export async function countArticles(domain: string, branch?: string): Promise<number> {
  try {
    const tree = await getTreeCached(branch);
    const prefix = `sites/${domain}/articles/`;
    return tree.filter(
      (f) =>
        f.path?.startsWith(prefix) &&
        f.type === "blob" &&
        f.path.endsWith(".md") &&
        !f.path.endsWith(".gitkeep") &&
        !f.path.slice(prefix.length).includes("/"),
    ).length;
  } catch (error: unknown) {
    if (isNotFoundError(error)) return 0;
    throw error;
  }
}

/** Count articles for multiple sites in parallel. */
export async function countArticlesForSites(
  sites: Array<{ domain: string; staging_branch: string | null }>,
): Promise<Record<string, number>> {
  const results = await Promise.allSettled(
    sites.map(async (s) => {
      const count = await countArticles(s.domain, s.staging_branch ?? undefined);
      return { domain: s.domain, count };
    }),
  );
  const counts: Record<string, number> = {};
  for (const r of results) {
    if (r.status === "fulfilled") {
      counts[r.value.domain] = r.value.count;
    }
  }
  return counts;
}

/** List articles for a site from the network repo.
 *  NOTE: Git-read fallback for `db/articles.ts`. In normal operation,
 *  reads go through MongoDB. */
export async function readArticles(domain: string, branch?: string): Promise<ArticleEntry[]> {
  const octokit = getOctokit();
  try {
    const tree = await getTreeCached(branch);
    const prefix = `sites/${domain}/articles/`;
    const mdEntries = tree.filter(
      (f) =>
        f.path?.startsWith(prefix) &&
        f.type === "blob" &&
        f.path.endsWith(".md") &&
        !f.path.endsWith(".gitkeep") &&
        !f.path.slice(prefix.length).includes("/"),
    );

    const results = await Promise.allSettled(
      mdEntries.map((entry) =>
        blobLimit(async () => {
          const { data } = await octokit.git.getBlob({
            owner: NETWORK_REPO_OWNER,
            repo: NETWORK_REPO_NAME,
            file_sha: entry.sha!,
          });
          const content = Buffer.from(data.content, "base64").toString("utf-8");
          const frontmatter = extractFrontmatter(content);
          const fileName = entry.path!.split("/").pop()!;
          return {
            slug: fileName.replace(".md", ""),
            title: (frontmatter.title as string) ?? fileName,
            type: (frontmatter.type as string) ?? "standard",
            status: (frontmatter.status as string) ?? "draft",
            publishDate: (frontmatter.publishDate as string) ?? "",
            featuredImage: (frontmatter.featuredImage as string) ?? undefined,
            score: (frontmatter.quality_score as number) ?? (frontmatter.score as number | undefined),
            scoreBreakdown: frontmatter.score_breakdown as ArticleEntry["scoreBreakdown"],
            qualityNote: frontmatter.quality_note as string | undefined,
            reviewerNotes: frontmatter.reviewer_notes as string | undefined,
            tags: frontmatterStringList(frontmatter.tags),
            topics: frontmatterStringList(frontmatter.topics),
          } as ArticleEntry;
        }),
      ),
    );

    const articles: ArticleEntry[] = [];
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) articles.push(r.value);
    }
    return articles;
  } catch (error: unknown) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
}

/** Commit multiple files atomically using the Git Data API. */
export async function commitSiteFiles(
  domain: string,
  files: Array<{ path: string; content: string | Buffer }>,
  message: string,
  branch: string = "main"
): Promise<void> {
  const octokit = getOctokit();

  // Get the latest commit SHA
  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const latestCommitSha = ref.object.sha;

  // Get the tree SHA of the latest commit
  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: latestCommitSha,
  });
  const baseTreeSha = commit.tree.sha;

  // Create blobs for each file
  const treeItems = await Promise.all(
    files.map(async (file) => {
      const { data: blob } = await octokit.git.createBlob({
        owner: NETWORK_REPO_OWNER,
        repo: NETWORK_REPO_NAME,
        content: Buffer.isBuffer(file.content)
          ? file.content.toString("base64")
          : Buffer.from(file.content).toString("base64"),
        encoding: "base64",
      });
      return {
        path: file.path,
        mode: "100644" as const,
        type: "blob" as const,
        sha: blob.sha,
      };
    })
  );

  // Create a new tree
  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: baseTreeSha,
    tree: treeItems,
  });

  // Create a new commit
  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message: `site(${domain}): ${message}`,
    tree: newTree.sha,
    parents: [latestCommitSha],
  });

  // Update the branch reference
  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
}

/**
 * Trigger the sync-kv workflow by pushing a .build-trigger file via the
 * Contents API. The push event on `sites/**` fires `sync-kv.yml`, which
 * seeds CONFIG_KV + R2 for the site.
 *
 * Only for "sync without changing anything" (Rebuild buttons, rename, new-site
 * creation). Any commit pushed under sites/** or overrides/** — including Git
 * Data API commits (createTree → createCommit → updateRef) — already fires
 * sync-kv; calling this after one just doubles the CI runs (the first gets
 * cancelled). Verified 2026-10-08 on the network repo's Actions history.
 *
 * NOTE: workflow_dispatch would be cleaner but requires `actions:write` scope
 * which the current GITHUB_TOKEN does not have.
 */
export async function triggerWorkflowViaPush(
  branch: string,
  siteFolder: string
): Promise<void> {
  const octokit = getOctokit();
  const triggerPath = `sites/${siteFolder}/.build-trigger`;

  let existingSha: string | undefined;
  try {
    const tree = await getTreeCached(branch);
    const entry = tree.find((f) => f.path === triggerPath && f.type === "blob");
    existingSha = entry?.sha;
  } catch {
    // File doesn't exist yet
  }
  invalidateTreeCache(branch);

  // KEEP createOrUpdateFileContents — triggers GitHub Actions
  await octokit.repos.createOrUpdateFileContents({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    path: triggerPath,
    message: `ci: trigger KV sync for ${siteFolder}`,
    content: Buffer.from(new Date().toISOString()).toString("base64"),
    sha: existingSha,
    branch,
  });
}

/** Current HEAD commit of a branch. */
export async function getBranchHeadSha(branch: string): Promise<string> {
  const octokit = getOctokit();
  const { data } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  return data.object.sha;
}

/**
 * Point `branch` at main's HEAD — but only if it is still at `expectedSha`, i.e. nothing was pushed
 * to it since the caller copied it to main. Returns false (branch untouched) when it moved, so the
 * caller can publish again instead of wiping the new commit. Moves the ref in place (one push
 * event) rather than delete + recreate. The check-then-update window is a single API round trip.
 */
export async function resetBranchToMainIfUnchanged(branch: string, expectedSha: string): Promise<boolean> {
  if ((await getBranchHeadSha(branch)) !== expectedSha) return false;
  const mainSha = await getBranchHeadSha("main");
  const octokit = getOctokit();
  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: mainSha,
    force: true,
  });
  invalidateTreeCache(branch);
  return true;
}

/** Create a new branch from an existing branch. */
export async function createBranch(
  branchName: string,
  fromBranch: string = "main"
): Promise<void> {
  const octokit = getOctokit();
  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${fromBranch}`,
  });
  await octokit.git.createRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `refs/heads/${branchName}`,
    sha: ref.object.sha,
  });
}

/** Merge a branch into main. */
export async function mergeBranchToMain(
  branchName: string,
  commitMessage: string
): Promise<string> {
  const octokit = getOctokit();
  const { data } = await octokit.repos.merge({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base: "main",
    head: branchName,
    commit_message: commitMessage,
  });
  return data.sha;
}

/** Delete a branch from the network repo. */
export async function deleteBranch(branchName: string): Promise<void> {
  const octokit = getOctokit();
  await octokit.git.deleteRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branchName}`,
  });
}


/**
 * Rename a site folder on a branch: `sites/<oldDomain>/` → `sites/<newDomain>/`.
 * Optionally also renames `overrides/<oldDomain>/` → `overrides/<newDomain>/`.
 * Uses blob SHA reuse — no file content is re-uploaded.
 */
export async function renameSiteFolder(
  branch: string,
  oldDomain: string,
  newDomain: string,
  includeOverrides: boolean = false,
): Promise<void> {
  const octokit = getOctokit();

  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const commitSha = ref.object.sha;

  const { data: srcTree } = await octokit.git.getTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    tree_sha: commitSha,
    recursive: "true",
  });

  const prefixes = [`sites/${oldDomain}/`];
  if (includeOverrides) prefixes.push(`overrides/${oldDomain}/`);

  const entries = srcTree.tree.filter(
    (e) => prefixes.some((p) => e.path?.startsWith(p)) && e.type === "blob" && e.sha && e.mode,
  );

  if (entries.length === 0) {
    throw new Error(`No files found under sites/${oldDomain}/ on branch ${branch}`);
  }

  // Build tree items: add files under new domain + delete files under old domain
  const treeItems = [
    ...entries.map((e) => ({
      path: e.path!
        .replace(`sites/${oldDomain}/`, `sites/${newDomain}/`)
        .replace(`overrides/${oldDomain}/`, `overrides/${newDomain}/`),
      mode: e.mode as "100644" | "100755" | "040000" | "160000" | "120000",
      type: "blob" as const,
      sha: e.sha!,
    })),
    ...entries.map((e) => ({
      path: e.path!,
      mode: "100644" as const,
      type: "blob" as const,
      sha: null as unknown as string,
    })),
  ];

  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: commitSha,
  });

  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: commit.tree.sha,
    tree: treeItems,
  });

  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message: `site(${oldDomain}): rename to ${newDomain}`,
    tree: newTree.sha,
    parents: [commitSha],
  });

  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
}
/**
 * List all sites that currently have a `staging/{site}` branch.
 *
 * The staging branches are the source of truth for "which sites exist in the
 * dashboard" — `sites/{site}/` on main only appears after publish-to-prod, so
 * we can't rely on the main tree for site enumeration.
 */
let _stagingSitesCache: { data: string[]; expiresAt: number } | null = null;

export async function listStagingSites(): Promise<string[]> {
  if (_stagingSitesCache && Date.now() < _stagingSitesCache.expiresAt) return _stagingSitesCache.data;

  const octokit = getOctokit();
  const { data } = await octokit.git.listMatchingRefs({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: "heads/staging/",
  });
  const result = data
    .map((r) => r.ref.replace(/^refs\/heads\/staging\//, ""))
    .filter((s) => s.length > 0);
  _stagingSitesCache = { data: result, expiresAt: Date.now() + 5 * 60_000 };
  return result;
}

/** Check if a branch exists in the network repo. */
export async function branchExists(branchName: string): Promise<boolean> {
  const octokit = getOctokit();
  try {
    await octokit.git.getRef({
      owner: NETWORK_REPO_OWNER,
      repo: NETWORK_REPO_NAME,
      ref: `heads/${branchName}`,
    });
    return true;
  } catch {
    return false;
  }
}

/** Fetch recent activity from git commit history. */
export async function fetchRecentActivity(
  limit: number = 10
): Promise<ActivityEvent[]> {
  const octokit = getOctokit();
  const { data: commits } = await octokit.repos.listCommits({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    per_page: limit,
  });

  return commits.map((commit) => {
    const msg = commit.commit.message;
    const timestamp = commit.commit.committer?.date ?? commit.commit.author?.date ?? "";
    const type = inferActivityType(msg);
    const domain = extractDomainFromCommit(msg);

    return {
      id: commit.sha.slice(0, 8),
      type,
      description: msg.split("\n")[0] ?? msg,
      timestamp,
      domain: domain ?? undefined,
    };
  });
}

/** Count articles published this week across all sites. */
export async function countArticlesThisWeek(): Promise<number> {
  const octokit = getOctokit();
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const since = weekAgo.toISOString();

  const { data: commits } = await octokit.repos.listCommits({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    since,
    per_page: 100,
  });

  // Count commits that look like article publishes
  return commits.filter(
    (c) =>
      c.commit.message.includes("article") ||
      c.commit.message.includes("publish")
  ).length;
}

/** Count failed builds from GitHub Actions. */
export async function countFailedBuilds(): Promise<number> {
  const octokit = getOctokit();
  try {
    const { data } = await octokit.actions.listWorkflowRunsForRepo({
      owner: NETWORK_REPO_OWNER,
      repo: NETWORK_REPO_NAME,
      status: "failure",
      per_page: 10,
      created: `>=${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0]}`,
    });
    return data.total_count;
  } catch {
    return 0;
  }
}

// --- Generic network repo operations ---

/**
 * Copy a site's entire directory from one branch to another using the Git
 * Tree API. This is O(1) API calls for the read phase (a single recursive
 * tree fetch) instead of O(N) per-file reads, making it safe for sites
 * with 100+ articles that would otherwise timeout on CloudGrid.
 *
 * The blob SHAs from the source branch are referenced directly in the new
 * commit tree on the target branch — no content is re-read or re-uploaded.
 */
export async function copySiteTreeToMain(
  domain: string,
  sourceBranch: string,
  commitMessage: string,
): Promise<string[]> {
  const octokit = getOctokit();
  const prefix = `sites/${domain}/`;
  const articlesPrefix = `sites/${domain}/articles/`;

  // 1. Get the source branch's full recursive tree (single API call)
  const { data: srcRef } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${sourceBranch}`,
  });
  const { data: srcTree } = await octokit.git.getTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    tree_sha: srcRef.object.sha,
    recursive: "true",
  });

  // 2. Filter to only this site's files
  const siteEntries = srcTree.tree.filter(
    (e) => e.path?.startsWith(prefix) && e.type === "blob" && e.sha && e.mode,
  );

  if (siteEntries.length === 0) {
    throw new Error(`No site files found on ${sourceBranch} for ${domain}`);
  }

  console.log(
    `[github] copySiteTreeToMain: ${siteEntries.length} files from ${sourceBranch} → main for ${domain}`,
  );

  // 3. Get main's current HEAD
  const { data: mainRef } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: "heads/main",
  });
  const mainHeadSha = mainRef.object.sha;
  const { data: mainCommit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: mainHeadSha,
  });

  // 3b. Get main's full tree to detect files deleted on staging
  const { data: mainTree } = await octokit.git.getTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    tree_sha: mainCommit.tree.sha,
    recursive: "true",
  });

  const mainSiteFiles = new Set(
    mainTree.tree
      .filter((e) => e.path?.startsWith(prefix) && e.type === "blob")
      .map((e) => e.path!),
  );
  const stagingSiteFiles = new Set(siteEntries.map((e) => e.path!));

  // Files on main but not on staging = deleted on staging
  const deletedPaths = [...mainSiteFiles].filter((p) => !stagingSiteFiles.has(p));

  // Extract article slugs from deleted article paths (for caller cleanup)
  const deletedArticleSlugs = deletedPaths
    .filter((p) => p.startsWith(articlesPrefix) && p.endsWith(".md"))
    .map((p) => p.slice(articlesPrefix.length, -3));

  if (deletedPaths.length > 0) {
    console.log(
      `[github] copySiteTreeToMain: deleting ${deletedPaths.length} files from main for ${domain}`,
    );
  }

  // 4. Create new tree on main with the source blob SHAs + deletions (no re-upload)
  const treeItems = [
    ...siteEntries.map((e) => ({
      path: e.path!,
      mode: e.mode as "100644" | "100755" | "040000" | "160000" | "120000",
      type: "blob" as const,
      sha: e.sha!,
    })),
    // Delete files that exist on main but were removed from staging
    ...deletedPaths.map((path) => ({
      path,
      mode: "100644" as const,
      type: "blob" as const,
      sha: null as unknown as string,
    })),
  ];

  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: mainCommit.tree.sha,
    tree: treeItems,
  });

  // 5. Commit and update ref
  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message: commitMessage,
    tree: newTree.sha,
    parents: [mainHeadSha],
  });
  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: "heads/main",
    sha: newCommit.sha,
  });

  return deletedArticleSlugs;
}

/** Commit multiple files to the network repo atomically (generic, no domain prefix). */
export async function commitNetworkFiles(
  files: Array<{ path: string; content: string | Buffer }>,
  message: string,
  branch: string = "main"
): Promise<void> {
  const octokit = getOctokit();
  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const latestCommitSha = ref.object.sha;
  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: latestCommitSha,
  });
  const treeItems = await Promise.all(
    files.map(async (file) => {
      const { data: blob } = await octokit.git.createBlob({
        owner: NETWORK_REPO_OWNER,
        repo: NETWORK_REPO_NAME,
        content: Buffer.isBuffer(file.content)
          ? file.content.toString("base64")
          : Buffer.from(file.content).toString("base64"),
        encoding: "base64",
      });
      return {
        path: file.path,
        mode: "100644" as const,
        type: "blob" as const,
        sha: blob.sha,
      };
    })
  );
  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: commit.tree.sha,
    tree: treeItems,
  });
  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message,
    tree: newTree.sha,
    parents: [latestCommitSha],
  });
  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
  invalidateTreeCache(branch);
}

/** List contents of a directory in the network repo (or a specified repo). */
export async function listNetworkDirectory(
  path: string,
  branch?: string,
  repo?: { owner: string; name: string },
): Promise<Array<{ name: string; type: string; path: string; sha?: string }>> {
  const octokit = getOctokit();
  const repoOwner = repo?.owner ?? NETWORK_REPO_OWNER;
  const repoName = repo?.name ?? NETWORK_REPO_NAME;
  try {
    const { data } = await octokit.repos.getContent({
      owner: repoOwner,
      repo: repoName,
      path,
      ...(branch ? { ref: branch } : {}),
    });
    if (!Array.isArray(data)) return [];
    return data.map((item) => ({
      name: item.name,
      type: item.type,
      path: item.path,
      sha: item.sha,
    }));
  } catch (error: unknown) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
}

/** Delete a single file from the network repo with a commit message. */
export async function deleteNetworkFile(
  filePath: string,
  message: string,
  branch: string = "main"
): Promise<void> {
  const octokit = getOctokit();
  const { data: ref } = await octokit.git.getRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
  });
  const latestCommitSha = ref.object.sha;
  const { data: commit } = await octokit.git.getCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    commit_sha: latestCommitSha,
  });
  const { data: newTree } = await octokit.git.createTree({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    base_tree: commit.tree.sha,
    tree: [{
      path: filePath,
      mode: "100644" as const,
      type: "blob" as const,
      sha: null as unknown as string,
    }],
  });
  const { data: newCommit } = await octokit.git.createCommit({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    message,
    tree: newTree.sha,
    parents: [latestCommitSha],
  });
  await octokit.git.updateRef({
    owner: NETWORK_REPO_OWNER,
    repo: NETWORK_REPO_NAME,
    ref: `heads/${branch}`,
    sha: newCommit.sha,
  });
  invalidateTreeCache(branch);
}

// --- Helpers ---

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status: number }).status === 404
  );
}

/** A frontmatter list (`tags`, `topics`) as strings; a single string counts as one item. */
function frontmatterStringList(value: unknown): string[] | undefined {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string");
}

function extractFrontmatter(
  markdown: string
): Record<string, unknown> {
  const match = markdown.match(/^---\n([\s\S]*?)\n---/);
  if (!match?.[1]) return {};
  try {
    return parseYaml(match[1]) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function inferActivityType(
  message: string
): ActivityEvent["type"] {
  const lower = message.toLowerCase();
  if (lower.includes("publish") || lower.includes("article")) return "article_published";
  if (lower.includes("flag") || lower.includes("review")) return "article_flagged";
  if (lower.includes("create site") || lower.includes("site(")) return "site_created";
  if (lower.includes("override") || lower.includes("ads")) return "override_activated";
  if (lower.includes("fail") || lower.includes("error")) return "build_failed";
  return "article_published";
}

function extractDomainFromCommit(message: string): string | null {
  // Match patterns like "site(coolnews.dev):" or "domain.com"
  const siteMatch = message.match(/site\(([^)]+)\)/);
  if (siteMatch?.[1]) return siteMatch[1];
  const domainMatch = message.match(/([a-z0-9-]+\.[a-z]{2,})/i);
  return domainMatch?.[1] ?? null;
}
