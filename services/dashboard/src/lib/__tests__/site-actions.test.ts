import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * `deleteArticleFromStagingCore` is the session-free body of the
 * `deleteArticleFromStaging` action, for server callers with no browser
 * session (the MCP `delete_article` tool). It must work in enforce mode with
 * no session, with the same Git + KV + Mongo writes as the action.
 */
const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: (...a: unknown[]) => authMock(...a) }));

const github = vi.hoisted(() => ({
  deleteFileFromBranch: vi.fn(async () => undefined),
}));
const cloudflare = vi.hoisted(() => ({
  deleteKVEntry: vi.fn(async () => undefined),
}));
const articles = vi.hoisted(() => ({
  upsertArticleMeta: vi.fn(async () => undefined),
}));
const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));

vi.mock("next/cache", () => cache);
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(async () => ({
    sites: [{ domain: "scoopella", staging_branch: "staging/scoopella" }, { domain: "nobranch" }],
  })),
}));
vi.mock("@/lib/github", () => github);
vi.mock("@/lib/cloudflare", () => cloudflare);
vi.mock("@/lib/constants", () => ({ getKvNamespaces: () => ({ staging: "kv-staging", prod: "kv-prod" }) }));
vi.mock("@/lib/db/articles", () => articles);

import { deleteArticleFromStagingCore } from "../site-actions";

describe("deleteArticleFromStagingCore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.AUTH_GATE_MODE;
  });

  it("deletes from Git, staging KV and marks Mongo deleted with no session", async () => {
    await deleteArticleFromStagingCore("scoopella", "old-story");
    expect(authMock).not.toHaveBeenCalled();
    expect(github.deleteFileFromBranch).toHaveBeenCalledWith(
      "sites/scoopella/articles/old-story.md",
      "staging/scoopella",
    );
    expect(cloudflare.deleteKVEntry).toHaveBeenCalledWith(
      "kv-staging",
      "article:scoopella:old-story",
      "scoopella",
    );
    expect(articles.upsertArticleMeta).toHaveBeenCalledWith(
      "scoopella",
      "old-story",
      "staging/scoopella",
      { status: "deleted" },
    );
    expect(cache.revalidatePath).toHaveBeenCalledWith("/sites/scoopella");
  });

  it("still marks Mongo when the staging KV delete fails (non-fatal)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cloudflare.deleteKVEntry.mockRejectedValueOnce(new Error("kv down"));
    await deleteArticleFromStagingCore("scoopella", "old-story");
    expect(articles.upsertArticleMeta).toHaveBeenCalled();
  });

  it("throws for an unknown site or a site without a staging branch", async () => {
    await expect(deleteArticleFromStagingCore("missing", "x")).rejects.toThrow(
      "Site missing not found in dashboard index",
    );
    await expect(deleteArticleFromStagingCore("nobranch", "x")).rejects.toThrow(
      "No staging branch found for nobranch",
    );
    expect(github.deleteFileFromBranch).not.toHaveBeenCalled();
  });
});
