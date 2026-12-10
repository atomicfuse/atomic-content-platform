import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * The actions whose bodies moved to `src/lib` still check the caller's role
 * before calling the session-free core; in log mode they behave as before.
 */
const authMock = vi.fn();
vi.mock("@/lib/auth", () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock("@/lib/db/auth-gate-events", () => ({ isGatePaused: vi.fn(async () => false) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const deleteCore = vi.fn<(...a: unknown[]) => Promise<void>>(async () => undefined);
vi.mock("@/lib/site-actions", () => ({
  deleteArticleFromStagingCore: (...a: unknown[]) => deleteCore(...a),
}));
const publishCore = vi.fn<(...a: unknown[]) => Promise<void>>(async () => undefined);
vi.mock("@/lib/publish-staging", () => ({
  publishStagingToProductionCore: (...a: unknown[]) => publishCore(...a),
  publishSiteToMain: vi.fn(),
  cleanupDeletedArticles: vi.fn(),
}));

import { deleteArticleFromStaging } from "../sites";
import { publishStagingToProduction } from "../wizard";
import { bulkPublishSite } from "../bulk-publish";

describe("moved actions check the role before the core", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.AUTH_GATE_MODE;
  });

  it("enforce + no session: the actions reject and never reach the core", async () => {
    process.env.AUTH_GATE_MODE = "enforce";
    await expect(deleteArticleFromStaging("scoopella", "old-story")).rejects.toThrow("Not signed in");
    await expect(publishStagingToProduction("scoopella")).rejects.toThrow("Not signed in");
    await expect(bulkPublishSite("scoopella")).rejects.toThrow("Not signed in");
    expect(deleteCore).not.toHaveBeenCalled();
    expect(publishCore).not.toHaveBeenCalled();
  });

  it("log mode (default): the actions call the core with the same arguments", async () => {
    await deleteArticleFromStaging("scoopella", "old-story");
    await publishStagingToProduction("scoopella");
    expect(await bulkPublishSite("buzzbriefdaily")).toEqual({ ok: true });
    expect(deleteCore).toHaveBeenCalledWith("scoopella", "old-story");
    expect(publishCore).toHaveBeenCalledWith("scoopella");
    expect(publishCore).toHaveBeenCalledWith("buzzbriefdaily");
    expect(authMock).not.toHaveBeenCalled();
  });
});
