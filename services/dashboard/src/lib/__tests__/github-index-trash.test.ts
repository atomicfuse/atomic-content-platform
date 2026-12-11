import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardIndex, DashboardSiteEntry, DeletedSiteEntry } from "@/types/dashboard";
import { api, commitIndex, repoIndex, resetFakeRepo } from "./helpers/fake-index-repo";

/**
 * Move to trash, restore, permanent delete and rename change
 * dashboard-index.yaml through `writeIndexWithRetry`, so a change someone else
 * commits between their read and their write is never overwritten.
 */

vi.mock("@octokit/rest", async () => (await import("./helpers/fake-index-repo")).octokitModule);
vi.mock("@octokit/plugin-retry", () => ({ retry: {} }));
vi.mock("@octokit/plugin-throttling", () => ({ throttling: {} }));

process.env.GITHUB_TOKEN = "test-token";

const github = await import("../github");

const INDEX_PATH = "dashboard-index.yaml";

function entry(domain: string, over: Partial<DashboardSiteEntry> = {}): DashboardSiteEntry {
  return {
    domain,
    status: "Ready",
    company: "ATL",
    vertical: "",
    staging_branch: `staging/${domain}`,
    ...over,
  } as DashboardSiteEntry;
}

function trashed(domain: string): DeletedSiteEntry {
  return { ...entry(domain), deleted_at: "2026-12-01T00:00:00Z" } as DeletedSiteEntry;
}

/** Site configs that exist, by path ("sites/<d>/site.yaml@<branch>"); everything else is a 404. */
let configs: Record<string, string> = {};

beforeEach(() => {
  vi.clearAllMocks();
  github.invalidateTreeCache();
  configs = {};
  resetFakeRepo({ sites: [entry("keep"), entry("gone")], deleted: [trashed("old")] } as DashboardIndex);
  const indexRead = api.getContent.getMockImplementation()!;
  api.getContent.mockImplementation(async (args: { path: string; ref?: string }) => {
    if (args.path === INDEX_PATH) return indexRead(args);
    const key = `${args.path}@${args.ref ?? "main"}`;
    if (key in configs) {
      return { data: { type: "file", sha: "cfg", content: Buffer.from(configs[key]!).toString("base64") } };
    }
    throw Object.assign(new Error("Not Found"), { status: 404 });
  });
});

/** After the next read of the index, someone else commits `change` (another replica / person). */
function otherWriterCommitsAfterFirstRead(change: (index: DashboardIndex) => void): void {
  let done = false;
  const wrap = (impl: (...a: never[]) => Promise<unknown>) =>
    async (...args: never[]): Promise<unknown> => {
      const res = await impl(...args);
      const path = (args[0] as { path?: string } | undefined)?.path;
      if (!done && (path === undefined || path === INDEX_PATH)) {
        done = true;
        const next = repoIndex();
        change(next);
        commitIndex(next);
      }
      return res;
    };
  api.getContent.mockImplementation(wrap(api.getContent.getMockImplementation()!));
  api.getBlob.mockImplementation(wrap(api.getBlob.getMockImplementation()!));
}

const siteDomains = (): string[] => repoIndex().sites.map((s) => s.domain);
const trashDomains = (): string[] => (repoIndex().deleted ?? []).map((s) => s.domain);

describe("removeSiteFromIndex (move to trash)", () => {
  it("moves the site to the trash", async () => {
    await github.removeSiteFromIndex("gone");
    expect(siteDomains()).toEqual(["keep"]);
    expect(trashDomains()).toEqual(["old", "gone"]);
  });

  it("keeps a change someone else committed between its read and its write", async () => {
    otherWriterCommitsAfterFirstRead((i) => i.sites.push(entry("brandnew")));
    await github.removeSiteFromIndex("gone");
    expect(siteDomains()).toEqual(["keep", "brandnew"]);
    expect(trashDomains()).toEqual(["old", "gone"]);
  });

  it("finishes without error if someone else already moved it to the trash", async () => {
    otherWriterCommitsAfterFirstRead((i) => {
      i.sites = i.sites.filter((s) => s.domain !== "gone");
      i.deleted = [...(i.deleted ?? []), trashed("gone")];
    });
    await github.removeSiteFromIndex("gone");
    expect(siteDomains()).toEqual(["keep"]);
    expect(trashDomains()).toEqual(["old", "gone"]);
  });

  it("throws for an unknown site without writing", async () => {
    await expect(github.removeSiteFromIndex("nosuch")).rejects.toThrow("Site nosuch not found");
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});

describe("restoreSiteInIndex", () => {
  it("restores the site as Staging when its staging branch has a config", async () => {
    configs["sites/old/site.yaml@staging/old"] = "domain: old\n";
    const index = await github.restoreSiteInIndex("old");
    expect(trashDomains()).toEqual([]);
    expect(repoIndex().sites.find((s) => s.domain === "old")).toMatchObject({ status: "Staging" });
    expect(index.sites.find((s) => s.domain === "old")).toMatchObject({ status: "Staging" });
  });

  it("keeps its status when only main has a config", async () => {
    configs["sites/old/site.yaml@main"] = "domain: old\n";
    await github.restoreSiteInIndex("old");
    expect(repoIndex().sites.find((s) => s.domain === "old")).toMatchObject({ status: "Ready" });
  });

  it("keeps a change someone else committed between its read and its write", async () => {
    otherWriterCommitsAfterFirstRead((i) => i.sites.push(entry("brandnew")));
    await github.restoreSiteInIndex("old");
    expect(siteDomains()).toEqual(["keep", "gone", "brandnew", "old"]);
    expect(trashDomains()).toEqual([]);
  });

  it("finishes without error if someone else already restored it", async () => {
    otherWriterCommitsAfterFirstRead((i) => {
      i.deleted = [];
      i.sites.push(entry("old"));
    });
    const index = await github.restoreSiteInIndex("old");
    expect(siteDomains()).toEqual(["keep", "gone", "old"]);
    expect(index.sites.find((s) => s.domain === "old")).toBeDefined();
  });

  it("throws when the site isn't in the trash, without writing", async () => {
    await expect(github.restoreSiteInIndex("keep")).rejects.toThrow("Site keep not found in trash");
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});

describe("permanentlyRemoveFromTrash", () => {
  it("drops the site from the trash and records it in history", async () => {
    await github.permanentlyRemoveFromTrash("old");
    expect(trashDomains()).toEqual([]);
    expect(repoIndex().history?.map((h) => h.domain)).toEqual(["old"]);
  });

  it("keeps a change someone else committed between its read and its write", async () => {
    otherWriterCommitsAfterFirstRead((i) => i.sites.push(entry("brandnew")));
    await github.permanentlyRemoveFromTrash("old");
    expect(siteDomains()).toEqual(["keep", "gone", "brandnew"]);
    expect(trashDomains()).toEqual([]);
  });

  it("finishes without adding a second history entry if someone else already deleted it", async () => {
    otherWriterCommitsAfterFirstRead((i) => {
      i.deleted = [];
      i.history = [{ domain: "old", permanently_deleted_at: "2026-12-11T00:00:00Z" } as NonNullable<DashboardIndex["history"]>[number]];
    });
    await github.permanentlyRemoveFromTrash("old");
    expect(repoIndex().history?.map((h) => h.domain)).toEqual(["old"]);
  });

  it("throws when the site isn't in the trash, without writing", async () => {
    await expect(github.permanentlyRemoveFromTrash("keep")).rejects.toThrow("Site keep not found in trash");
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});

describe("renameSiteInIndex", () => {
  it("renames the entry and its staging branch", async () => {
    await github.renameSiteInIndex("gone", "fresh", "staging/fresh");
    expect(siteDomains()).toEqual(["keep", "fresh"]);
    expect(repoIndex().sites[1]).toMatchObject({ staging_branch: "staging/fresh", company: "ATL" });
  });

  it("keeps a change someone else committed between its read and its write", async () => {
    otherWriterCommitsAfterFirstRead((i) => i.sites.push(entry("brandnew")));
    await github.renameSiteInIndex("gone", "fresh", "staging/fresh");
    expect(siteDomains()).toEqual(["keep", "fresh", "brandnew"]);
  });

  it("does nothing when the old name isn't in the list", async () => {
    await github.renameSiteInIndex("nosuch", "fresh", "staging/fresh");
    expect(api.createOrUpdateFileContents).not.toHaveBeenCalled();
  });
});
