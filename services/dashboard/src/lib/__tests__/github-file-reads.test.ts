import { beforeEach, describe, expect, it, vi } from "vitest";

// One fake Octokit shared by every instance the module creates.
const api = vi.hoisted(() => ({
  getContent: vi.fn(),
  getBlob: vi.fn(),
  getRef: vi.fn(),
  getTree: vi.fn(),
}));

vi.mock("@octokit/rest", () => {
  class FakeOctokit {
    repos = { getContent: api.getContent };
    git = { getBlob: api.getBlob, getRef: api.getRef, getTree: api.getTree };
    static plugin(): typeof FakeOctokit {
      return FakeOctokit;
    }
  }
  return { Octokit: FakeOctokit };
});
vi.mock("@octokit/plugin-retry", () => ({ retry: {} }));
vi.mock("@octokit/plugin-throttling", () => ({ throttling: {} }));

process.env.GITHUB_TOKEN = "test-token";

const github = await import("../github");

const b64 = (text: string): string => Buffer.from(text).toString("base64");
const notFound = (): Error => Object.assign(new Error("Not Found"), { status: 404 });

beforeEach(() => {
  vi.clearAllMocks();
  github.invalidateTreeCache();
  api.getRef.mockImplementation(({ ref }: { ref: string }) =>
    Promise.resolve({ data: { object: { sha: `sha-${ref}` } } }),
  );
  api.getTree.mockResolvedValue({ data: { truncated: false, tree: [] } });
});

describe("single-file reads go by path, never through the branch tree", () => {
  it("readFileContent reads one file from the given branch without loading the tree", async () => {
    api.getContent.mockResolvedValue({ data: { type: "file", sha: "f1", content: b64("hello\n") } });

    const text = await github.readFileContent("sites/a.com/articles/x.md", "staging/a.com");

    expect(text).toBe("hello\n");
    expect(api.getContent).toHaveBeenCalledWith(
      expect.objectContaining({ path: "sites/a.com/articles/x.md", ref: "staging/a.com" }),
    );
    expect(api.getTree).not.toHaveBeenCalled();
    expect(github.treeCacheSize()).toBe(0);
  });

  it("defaults to main", async () => {
    api.getContent.mockResolvedValue({ data: { type: "file", sha: "f1", content: b64("x") } });
    await github.readFileContent("org.yaml");
    expect(api.getContent).toHaveBeenCalledWith(expect.objectContaining({ ref: "main" }));
  });

  it("returns null for a missing file or branch, and for a directory", async () => {
    api.getContent.mockRejectedValueOnce(notFound());
    expect(await github.readFileContent("nope.md", "staging/gone.com")).toBeNull();

    api.getContent.mockResolvedValueOnce({ data: [{ type: "file", name: "a.md" }] });
    expect(await github.readFileContent("sites/a.com/articles")).toBeNull();
  });

  it("still throws on other GitHub errors", async () => {
    api.getContent.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
    await expect(github.readFileContent("org.yaml")).rejects.toThrow("boom");
  });

  it("fetches files over 1 MB (no inline content) as a blob by sha", async () => {
    api.getContent.mockResolvedValue({ data: { type: "file", sha: "big", content: "" } });
    api.getBlob.mockResolvedValue({ data: { content: "AAEC\nAwQ=" } });

    expect(await github.readFileBase64("sites/a.com/assets/logo.png", "staging/a.com")).toBe("AAECAwQ=");
    expect(api.getBlob).toHaveBeenCalledWith(expect.objectContaining({ file_sha: "big" }));
  });

  it("readSiteConfig parses site.yaml read by path", async () => {
    api.getContent.mockResolvedValue({ data: { type: "file", sha: "s", content: b64("domain: a.com\n") } });
    expect(await github.readSiteConfig("a.com", "staging/a.com")).toEqual({ domain: "a.com" });
    expect(api.getTree).not.toHaveBeenCalled();
  });
});

describe("branch tree cache stays bounded", () => {
  it(`keeps at most TREE_CACHE_MAX branches, dropping the least recently used`, async () => {
    const branches = Array.from({ length: github.TREE_CACHE_MAX + 5 }, (_, i) => `staging/site${i}.com`);
    for (const b of branches) await github.countArticles("x.com", b);

    expect(github.treeCacheSize()).toBe(github.TREE_CACHE_MAX);
    expect(github.getTreeCacheCommitSha(branches[0])).toBeNull();
    expect(github.getTreeCacheCommitSha(branches[branches.length - 1])).toBe(
      `sha-heads/${branches[branches.length - 1]}`,
    );
  });

  it("a cache hit refreshes recency so a busy branch is not evicted", async () => {
    await github.countArticles("x.com", "main");
    for (let i = 0; i < github.TREE_CACHE_MAX - 1; i++) await github.countArticles("x.com", `staging/s${i}.com`);
    await github.countArticles("x.com", "main"); // hit → most recent
    await github.countArticles("x.com", "staging/new.com"); // evicts the oldest, not main

    expect(github.getTreeCacheCommitSha("main")).not.toBeNull();
    expect(github.getTreeCacheCommitSha("staging/s0.com")).toBeNull();
    expect(api.getTree).toHaveBeenCalledTimes(github.TREE_CACHE_MAX + 1);
  });
});
