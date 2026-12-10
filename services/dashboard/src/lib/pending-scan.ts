import { Octokit } from "@octokit/rest";
import { NETWORK_REPO_OWNER, NETWORK_REPO_NAME } from "@/lib/constants";
import { summarisePendingFiles, type PendingSummary } from "@/lib/pending-changes";

export const COMPARE_TIMEOUT_MS = 20_000;

/**
 * Compare `main...<stagingBranch>` for one site and summarise the files under
 * `sites/<domain>/` (same call and filter as `staging-status`). Throws on a
 * failed or timed-out compare. Shared by the pending-changes route and the MCP `get_site`.
 */
export async function comparePendingForSite(
  octokit: Octokit,
  domain: string,
  stagingBranch: string,
): Promise<PendingSummary> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMPARE_TIMEOUT_MS);
  try {
    const compare = octokit.repos.compareCommitsWithBasehead({
      owner: NETWORK_REPO_OWNER,
      repo: NETWORK_REPO_NAME,
      basehead: `main...${stagingBranch}`,
      request: { signal: controller.signal },
    });
    const timeout = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () =>
        reject(new Error(`Timed out after ${COMPARE_TIMEOUT_MS / 1000}s comparing staging to main`)),
      );
    });
    const { data } = await Promise.race([compare, timeout]);
    return summarisePendingFiles(domain, data.files ?? []);
  } finally {
    clearTimeout(timer);
  }
}
