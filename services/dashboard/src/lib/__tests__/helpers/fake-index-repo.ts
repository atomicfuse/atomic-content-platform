/**
 * In-memory stand-in for the network repo's dashboard-index.yaml on GitHub,
 * for tests that run the real `lib/github.ts` index helpers. It keeps one
 * file with a blob SHA; a Contents API write whose `sha` isn't the current one
 * gets a 409 (a missing `sha` on the existing file a 422), as GitHub does. Use it from a test with:
 *
 *   vi.mock("@octokit/rest", async () => (await import("./helpers/fake-index-repo")).octokitModule);
 *   vi.mock("@octokit/plugin-retry", () => ({ retry: {} }));
 *   vi.mock("@octokit/plugin-throttling", () => ({ throttling: {} }));
 */
import { vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { DashboardIndex } from "@/types/dashboard";

export const repo = {
  content: "",
  sha: "v0",
  version: 0,
  /** Make the next N writes fail with `failStatus` regardless of SHA. */
  failNextWrites: 0,
  failStatus: 409,
};

export const api = {
  getContent: vi.fn(),
  getRef: vi.fn(),
  getTree: vi.fn(),
  getBlob: vi.fn(),
  createOrUpdateFileContents: vi.fn(),
};

class FakeOctokit {
  repos = { getContent: api.getContent, createOrUpdateFileContents: api.createOrUpdateFileContents };
  git = { getRef: api.getRef, getTree: api.getTree, getBlob: api.getBlob };
  static plugin(): typeof FakeOctokit {
    return FakeOctokit;
  }
}

export const octokitModule = { Octokit: FakeOctokit };

export const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const b64 = (text: string): string => Buffer.from(text).toString("base64");

/** Commit `index` as a new version of the file (as another writer would). */
export function commitIndex(index: DashboardIndex): void {
  repo.content = stringifyYaml(index);
  repo.version++;
  repo.sha = `v${repo.version}`;
}

/** The index as currently committed. */
export function repoIndex(): DashboardIndex {
  return parseYaml(repo.content) as DashboardIndex;
}

/** Reset the repo to `index` at version v0 and install the default fakes. */
export function resetFakeRepo(index: DashboardIndex): void {
  repo.content = stringifyYaml(index);
  repo.sha = "v0";
  repo.version = 0;
  repo.failNextWrites = 0;
  repo.failStatus = 409;
  process.env.GITHUB_TOKEN = "test-token";

  api.getContent.mockImplementation(async () => {
    await tick();
    return { data: { type: "file", sha: repo.sha, content: b64(repo.content) } };
  });
  api.getRef.mockImplementation(async () => ({ data: { object: { sha: `commit-${repo.version}` } } }));
  api.getTree.mockImplementation(async () => {
    await tick();
    return { data: { truncated: false, tree: [{ path: "dashboard-index.yaml", type: "blob", sha: repo.sha }] } };
  });
  api.getBlob.mockImplementation(async () => ({ data: { content: b64(repo.content) } }));
  api.createOrUpdateFileContents.mockImplementation(
    async ({ sha, content }: { sha?: string; content: string }) => {
      await tick();
      if (repo.failNextWrites > 0) {
        repo.failNextWrites--;
        throw Object.assign(new Error("dashboard-index.yaml does not match"), { status: repo.failStatus });
      }
      if (sha === undefined && repo.content) {
        throw Object.assign(new Error('"sha" wasn\'t supplied'), { status: 422 });
      }
      if (sha !== repo.sha) {
        throw Object.assign(new Error("dashboard-index.yaml does not match"), { status: 409 });
      }
      repo.version++;
      repo.sha = `v${repo.version}`;
      repo.content = Buffer.from(content, "base64").toString("utf-8");
      return { data: {} };
    },
  );
}
