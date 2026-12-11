import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardSiteEntry } from "@/types/dashboard";
import { api, commitIndex, repo, repoIndex, resetFakeRepo, tick } from "./helpers/fake-index-repo";

/**
 * Every read-modify-write of dashboard-index.yaml goes through
 * `writeIndexWithRetry`: a fresh read WITH its SHA, the change applied to that
 * copy, and a compare-and-swap write against that SHA; on 409/422 it re-reads
 * and re-applies (up to 4 retries). So concurrent writers never drop each
 * other's changes. The fake GitHub (helpers/fake-index-repo.ts) rejects a
 * write whose SHA isn't the current one, as the Contents API does.
 */

vi.mock("@octokit/rest", async () => (await import("./helpers/fake-index-repo")).octokitModule);
vi.mock("@octokit/plugin-retry", () => ({ retry: {} }));
vi.mock("@octokit/plugin-throttling", () => ({ throttling: {} }));

process.env.GITHUB_TOKEN = "test-token";

const github = await import("../github");

function entry(domain: string): DashboardSiteEntry {
  return { domain, status: "Staging", company: "ATL", vertical: "" } as DashboardSiteEntry;
}

const domains = (): string[] => repoIndex().sites.map((s) => s.domain);

beforeEach(() => {
  vi.clearAllMocks();
  github.invalidateTreeCache();
  resetFakeRepo({ sites: [entry("oldsite")], deleted: [] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("readDashboardIndexWithSha / writeDashboardIndex(expectedSha)", () => {
  it("returns the index with the SHA of the version read", async () => {
    const { index, sha } = await github.readDashboardIndexWithSha();
    expect(sha).toBe("v0");
    expect(index.sites.map((s) => s.domain)).toEqual(["oldsite"]);
  });

  it("a write with expectedSha uses it, not the tree cache, and is rejected once the file moved on", async () => {
    const { index, sha } = await github.readDashboardIndexWithSha();
    commitIndex({ sites: [entry("oldsite"), entry("other")], deleted: [] });
    index.sites.push(entry("mine"));
    await expect(github.writeDashboardIndex(index, "msg", sha)).rejects.toMatchObject({ status: 409 });
    expect(api.getTree).not.toHaveBeenCalled();
    expect(domains()).toEqual(["oldsite", "other"]);
  });
});

describe("CAS writes fail fast", () => {
  it("a write with expectedSha turns off plugin-retry for the PUT, so a 409 reaches the loop at once", async () => {
    const { index, sha } = await github.readDashboardIndexWithSha();
    await github.writeDashboardIndex(index, "msg", sha);
    expect(api.createOrUpdateFileContents.mock.calls[0]![0]).toMatchObject({ sha: "v0", request: { retries: 0 } });
  });

  it("a write without expectedSha keeps the default retries", async () => {
    const { index } = await github.readDashboardIndexWithSha();
    await github.writeDashboardIndex(index, "msg");
    const opts = api.createOrUpdateFileContents.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts.sha).toBe("v0");
    expect(opts).not.toHaveProperty("request");
  });

  it("writeIndexWithRetry writes with retries: 0", async () => {
    await github.addSitesToIndex([entry("newsite")]);
    expect(api.createOrUpdateFileContents.mock.calls[0]![0]).toMatchObject({ request: { retries: 0 } });
  });
});

describe("large-index guard (Contents API returns no content over 1 MB)", () => {
  const tooLarge = { data: { type: "file", sha: "v0", encoding: "none", content: "", size: 1_200_000 } };

  it("readDashboardIndexWithSha throws instead of returning an empty index", async () => {
    api.getContent.mockResolvedValueOnce(tooLarge);
    await expect(github.readDashboardIndexWithSha()).rejects.toThrow(/1 MB limit/);
  });

  it("readDashboardIndex({ fresh: true }) throws too", async () => {
    api.getContent.mockResolvedValueOnce(tooLarge);
    await expect(github.readDashboardIndex({ fresh: true })).rejects.toThrow(/would wipe the index/);
  });

  it("empty content on a non-empty file throws as well", async () => {
    api.getContent.mockResolvedValueOnce({ data: { type: "file", sha: "v0", encoding: "base64", content: "", size: 500 } });
    await expect(github.readDashboardIndexWithSha()).rejects.toThrow(/could not be read/);
  });

  it("a read-modify-write never writes when the index can't be read", async () => {
    api.getContent.mockResolvedValueOnce(tooLarge);
    await expect(github.addSitesToIndex([entry("newsite")])).rejects.toThrow(/1 MB limit/);
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
    expect(domains()).toEqual(["oldsite"]);
  });
});

describe("addSitesToIndex", () => {
  it("reads the index fresh (Contents API), not through the tree cache", async () => {
    await github.addSitesToIndex([entry("newsite")]);
    expect(api.getContent).toHaveBeenCalledWith(expect.objectContaining({ path: "dashboard-index.yaml", ref: "main" }));
    expect(api.getBlob).not.toHaveBeenCalled();
    expect(api.createOrUpdateFileContents).toHaveBeenCalledWith(
      expect.objectContaining({ sha: "v0", message: "dashboard: sync 1 domains from Cloudflare" }),
    );
    expect(domains()).toEqual(["oldsite", "newsite"]);
  });

  it("on a 409 re-reads fresh and retries the write", async () => {
    repo.failNextWrites = 1;
    const index = await github.addSitesToIndex([entry("newsite")]);
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(2);
    expect(api.getContent).toHaveBeenCalledTimes(2);
    expect(domains()).toEqual(["oldsite", "newsite"]);
    expect(index.sites.map((s) => s.domain)).toEqual(["oldsite", "newsite"]);
  });

  it("retries a 422 too, and gives up after 4 retries", async () => {
    vi.useFakeTimers();
    repo.failNextWrites = 99;
    repo.failStatus = 422;
    const result = expect(github.addSitesToIndex([entry("newsite")])).rejects.toThrow("does not match");
    await vi.runAllTimersAsync();
    await result;
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(5);
    expect(domains()).toEqual(["oldsite"]);
  });

  it("retries a transient 502 on the PUT and then succeeds", async () => {
    repo.failNextWrites = 1;
    repo.failStatus = 502;
    await github.addSitesToIndex([entry("newsite")]);
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(2);
    expect(api.getContent).toHaveBeenCalledTimes(2);
    expect(domains()).toEqual(["oldsite", "newsite"]);
  });

  it("retries a network error with no status (timeout) and then succeeds", async () => {
    api.createOrUpdateFileContents.mockRejectedValueOnce(new Error("socket hang up"));
    await github.addSitesToIndex([entry("newsite")]);
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(2);
    expect(domains()).toEqual(["oldsite", "newsite"]);
  });

  it("does not retry another 4xx (e.g. 403)", async () => {
    repo.failNextWrites = 1;
    repo.failStatus = 403;
    await expect(github.addSitesToIndex([entry("newsite")])).rejects.toMatchObject({ status: 403 });
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(1);
    expect(domains()).toEqual(["oldsite"]);
  });

  it("two concurrent calls both end up in the index", async () => {
    await Promise.all([
      github.addSitesToIndex([entry("alpha")]),
      github.addSitesToIndex([entry("beta")]),
    ]);
    expect(domains().sort()).toEqual(["alpha", "beta", "oldsite"]);
  });

  it("staggered: B reads before A writes and looks the SHA up after A's write — both survive", async () => {
    // The reviewer's lost-update probe: B's (old) tree-cache SHA lookup is slow,
    // so it would have picked up A's new SHA and overwritten A.
    let treeCalls = 0;
    api.getTree.mockImplementation(async () => {
      treeCalls++;
      const ticks = treeCalls === 2 ? 20 : 1;
      for (let i = 0; i < ticks; i++) await tick();
      return { data: { truncated: false, tree: [{ path: "dashboard-index.yaml", type: "blob", sha: repo.sha }] } };
    });
    await Promise.all([
      github.addSitesToIndex([entry("alpha")]),
      github.addSitesToIndex([entry("beta")]),
    ]);
    expect(domains().sort()).toEqual(["alpha", "beta", "oldsite"]);
  });

  it("staggered: A's write is slow, B commits first — A's stale write is refused and retried", async () => {
    const realWrite = api.createOrUpdateFileContents.getMockImplementation()!;
    let writeCalls = 0;
    api.createOrUpdateFileContents.mockImplementation(async (args: { sha?: string; content: string }) => {
      writeCalls++;
      if (writeCalls === 1) for (let i = 0; i < 20; i++) await tick();
      return realWrite(args);
    });
    await Promise.all([
      github.addSitesToIndex([entry("alpha")]),
      github.addSitesToIndex([entry("beta")]),
    ]);
    expect(domains().sort()).toEqual(["alpha", "beta", "oldsite"]);
    expect(writeCalls).toBe(3);
  });

  it("another replica's write between our read and write is kept", async () => {
    let first = true;
    const realRead = api.getContent.getMockImplementation()!;
    api.getContent.mockImplementation(async (args: unknown) => {
      const res = await realRead(args);
      if (first) {
        first = false;
        commitIndex({ sites: [...repoIndex().sites, entry("fromreplica")], deleted: [] });
      }
      return res;
    });
    await github.addSitesToIndex([entry("mine")]);
    expect(domains()).toEqual(["oldsite", "fromreplica", "mine"]);
  });

  it("does nothing when every entry is already there", async () => {
    await github.addSitesToIndex([entry("oldsite")]);
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});

describe("updateSiteInIndex goes through the same compare-and-swap loop", () => {
  it("a concurrent addSitesToIndex and updateSiteInIndex both land", async () => {
    await Promise.all([
      github.addSitesToIndex([entry("alpha")]),
      github.updateSiteInIndex("oldsite", { company: "NGC" }),
    ]);
    const index = repoIndex();
    expect(index.sites.map((s) => s.domain)).toEqual(["oldsite", "alpha"]);
    expect(index.sites[0]!.company).toBe("NGC");
  });

  it("still throws for an unknown site without writing", async () => {
    await expect(github.updateSiteInIndex("nosuch", { company: "NGC" })).rejects.toThrow("Site nosuch not found");
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});

describe("writeIndexWithRetry", () => {
  it("gives up after 4 retries and rethrows the conflict", async () => {
    vi.useFakeTimers();
    repo.failNextWrites = 99;
    const mutate = vi.fn((idx: { sites: DashboardSiteEntry[] }) => {
      idx.sites.push(entry("x"));
    });
    const result = expect(github.writeIndexWithRetry(mutate, "msg")).rejects.toMatchObject({ status: 409 });
    await vi.runAllTimersAsync();
    await result;
    expect(mutate).toHaveBeenCalledTimes(5);
  });

  it("a non-conflict client error (4xx) is not retried", async () => {
    repo.failNextWrites = 1;
    repo.failStatus = 404;
    await expect(github.writeIndexWithRetry(() => undefined, "msg")).rejects.toMatchObject({ status: 404 });
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(1);
  });

  it("null from mutate skips the write", async () => {
    const index = await github.writeIndexWithRetry(() => null, "msg");
    expect(index.sites.map((s) => s.domain)).toEqual(["oldsite"]);
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});
