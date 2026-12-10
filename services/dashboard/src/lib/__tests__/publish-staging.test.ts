import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * `publishStagingToProductionCore` is the session-free body of the
 * `publishStagingToProduction` action, used by `bulkPublishSite` and any
 * server caller with no browser session. It must work in enforce mode with
 * no session.
 */
const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: (...a: unknown[]) => authMock(...a) }));

const github = vi.hoisted(() => ({
  copySiteTreeToMain: vi.fn(async (): Promise<string[]> => []),
  getBranchHeadSha: vi.fn(async () => "s1"),
  resetBranchToMainIfUnchanged: vi.fn(async () => true),
}));
const cloudflare = vi.hoisted(() => ({
  bulkDeleteKV: vi.fn(async () => undefined),
  deleteR2Objects: vi.fn(async () => undefined),
}));
const articles = vi.hoisted(() => ({ deleteArticlesMeta: vi.fn(async () => undefined) }));
const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));

vi.mock("next/cache", () => cache);
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(async () => ({
    sites: [{ domain: "buzzbriefdaily", staging_branch: "staging/buzzbriefdaily" }],
  })),
}));
vi.mock("@/lib/github", () => github);
vi.mock("@/lib/cloudflare", () => cloudflare);
vi.mock("@/lib/constants", () => ({
  getKvNamespaces: () => ({ staging: "kv-staging", prod: "kv-prod" }),
  R2_BUCKET_PROD: "atl-assets-prod",
}));
vi.mock("@/lib/db/articles", () => articles);

import { publishStagingToProductionCore } from "../publish-staging";

describe("publishStagingToProductionCore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUTH_GATE_MODE = "enforce";
    authMock.mockResolvedValue(null);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env.AUTH_GATE_MODE;
  });

  it("publishes staging to main with no session", async () => {
    await expect(publishStagingToProductionCore("buzzbriefdaily")).resolves.toBeUndefined();
    expect(authMock).not.toHaveBeenCalled();
    expect(github.copySiteTreeToMain).toHaveBeenCalledWith(
      "buzzbriefdaily",
      "staging/buzzbriefdaily",
      "site(buzzbriefdaily): publish staging edits to production",
    );
    expect(github.resetBranchToMainIfUnchanged).toHaveBeenCalledWith("staging/buzzbriefdaily", "s1");
    expect(cache.revalidatePath).toHaveBeenCalledWith("/");
    expect(cache.revalidatePath).toHaveBeenCalledWith("/sites/buzzbriefdaily");
  });

  it("cleans up deleted articles: prod KV, then Mongo (main + staging), then R2", async () => {
    github.copySiteTreeToMain.mockResolvedValueOnce(["gone"]);
    await publishStagingToProductionCore("buzzbriefdaily");
    expect(cloudflare.bulkDeleteKV).toHaveBeenCalledWith(
      "kv-prod",
      ["article:buzzbriefdaily:gone"],
      "buzzbriefdaily",
    );
    expect(articles.deleteArticlesMeta).toHaveBeenCalledWith("buzzbriefdaily", ["gone"], "main");
    expect(articles.deleteArticlesMeta).toHaveBeenCalledWith(
      "buzzbriefdaily",
      ["gone"],
      "staging/buzzbriefdaily",
    );
    expect(cloudflare.deleteR2Objects).toHaveBeenCalledWith(
      "atl-assets-prod",
      ["buzzbriefdaily/assets/images/gone.webp"],
      "buzzbriefdaily",
    );
  });

  it("throws for an unknown site", async () => {
    await expect(publishStagingToProductionCore("missing")).rejects.toThrow(
      "Site missing not found in dashboard index",
    );
  });
});
