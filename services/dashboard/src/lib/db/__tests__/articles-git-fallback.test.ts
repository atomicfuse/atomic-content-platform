import { beforeEach, describe, expect, it, vi } from "vitest";

// Git fallback (local dev): USE_MONGO_READS is off.
delete process.env.USE_MONGO_READS;

const api = vi.hoisted(() => ({
  getBlob: vi.fn(),
  getRef: vi.fn(),
  getTree: vi.fn(),
}));

vi.mock("@octokit/rest", () => {
  class FakeOctokit {
    repos = { getContent: vi.fn() };
    git = { getBlob: api.getBlob, getRef: api.getRef, getTree: api.getTree };
    static plugin(): typeof FakeOctokit {
      return FakeOctokit;
    }
  }
  return { Octokit: FakeOctokit };
});
vi.mock("@octokit/plugin-retry", () => ({ retry: {} }));
vi.mock("@octokit/plugin-throttling", () => ({ throttling: {} }));
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.reject(new Error("no Mongo in the Git path"))) }));

process.env.GITHUB_TOKEN = "test-token";

const github = await import("../../github");
const { getArticlesMeta, getArticleMeta } = await import("../articles");

const b64 = (text: string): string => Buffer.from(text).toString("base64");

const FILES: Record<string, string> = {
  "with-topics": "---\ntitle: Puppy food\nstatus: published\ntopics:\n  - Puppy Care\ntags:\n  - dogs\n  - food\n---\nBody",
  "tags-only": "---\ntitle: Old one\nstatus: published\ntags: [Dog Food]\n---\nBody",
  "single-tag": "---\ntitle: Single\nstatus: draft\ntags: cats\n---\nBody",
  "no-lists": "---\ntitle: Bare\nstatus: published\n---\nBody",
};

beforeEach(() => {
  vi.clearAllMocks();
  github.invalidateTreeCache();
  api.getRef.mockResolvedValue({ data: { object: { sha: "sha-head" } } });
  api.getTree.mockResolvedValue({
    data: {
      truncated: false,
      tree: Object.keys(FILES).map((slug) => ({
        path: `sites/wagnotes/articles/${slug}.md`,
        type: "blob",
        sha: `blob-${slug}`,
      })),
    },
  });
  api.getBlob.mockImplementation(({ file_sha }: { file_sha: string }) =>
    Promise.resolve({ data: { content: b64(FILES[file_sha.replace(/^blob-/, "")] ?? "") } }),
  );
});

describe("Git fallback keeps frontmatter tags and topics", () => {
  it("readArticles carries tags and topics", async () => {
    const entries = await github.readArticles("wagnotes", "staging/wagnotes");
    const bySlug = Object.fromEntries(entries.map((e) => [e.slug, e]));
    expect(bySlug["with-topics"]).toMatchObject({ topics: ["Puppy Care"], tags: ["dogs", "food"] });
    expect(bySlug["tags-only"]).toMatchObject({ tags: ["Dog Food"] });
    expect(bySlug["tags-only"]?.topics).toBeUndefined();
    expect(bySlug["single-tag"]?.tags).toEqual(["cats"]);
    expect(bySlug["no-lists"]?.tags).toBeUndefined();
  });

  it("getArticlesMeta maps them through", async () => {
    const metas = await getArticlesMeta("wagnotes", "staging/wagnotes");
    const bySlug = Object.fromEntries(metas.map((m) => [m.slug, m]));
    expect(bySlug["with-topics"]).toMatchObject({
      domain: "wagnotes",
      branch: "staging/wagnotes",
      topics: ["Puppy Care"],
      tags: ["dogs", "food"],
    });
    expect(bySlug["tags-only"]?.tags).toEqual(["Dog Food"]);
    expect(bySlug["no-lists"]).not.toHaveProperty("tags");
    expect(bySlug["no-lists"]).not.toHaveProperty("topics");
  });

  it("getArticleMeta maps them through", async () => {
    const meta = await getArticleMeta("wagnotes", "with-topics", "staging/wagnotes");
    expect(meta).toMatchObject({ topics: ["Puppy Care"], tags: ["dogs", "food"] });
  });
});
