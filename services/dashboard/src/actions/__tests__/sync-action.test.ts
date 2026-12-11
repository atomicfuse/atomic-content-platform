import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DashboardIndex } from "@/types/dashboard";

/**
 * A fake network repo: `git.index` is dashboard-index.yaml on main.
 * `writeIndexWithRetry` behaves like the real one — `mutate` runs on a fresh
 * copy; `git.conflicts` holds versions that "land first", so each one is an
 * attempt that loses the compare-and-swap and is re-read and re-applied.
 */
const git = vi.hoisted(() => ({
  index: { sites: [], deleted: [] } as unknown as DashboardIndex,
  conflicts: [] as DashboardIndex[],
  writes: 0,
  message: "",
}));

vi.mock("@/lib/cloudflare", () => ({ listDomainsWithPagesInfo: vi.fn() }));
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(),
  updateDashboardIndexEntry: vi.fn().mockResolvedValue(undefined),
  deleteDashboardIndexEntry: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/db/site-configs", () => ({ getSiteConfig: vi.fn() }));
vi.mock("@/lib/github", () => ({
  writeDashboardIndex: vi.fn(async (index: DashboardIndex, message: string) => {
    git.index = structuredClone(index);
    git.writes++;
    git.message = message;
  }),
  readDashboardIndexWithSha: vi.fn(async () => ({ index: structuredClone(git.index), sha: "sha-1" })),
  writeIndexWithRetry: vi.fn(
    async (
      mutate: (fresh: DashboardIndex) => DashboardIndex | void | null,
      message: string | (() => string),
    ): Promise<DashboardIndex> => {
      const attempts = [...git.conflicts.splice(0), git.index];
      for (let i = 0; i < attempts.length; i++) {
        const fresh = structuredClone(attempts[i]!);
        const result = mutate(fresh);
        if (result === null) return fresh;
        if (i < attempts.length - 1) continue; // lost the compare-and-swap: re-read
        git.index = structuredClone(result ?? fresh);
        git.writes++;
        git.message = typeof message === "function" ? message() : message;
        return git.index;
      }
      throw new Error("unreachable");
    },
  ),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { syncDomainsFromCloudflare } from "../sync";
import { listDomainsWithPagesInfo } from "@/lib/cloudflare";
import {
  getDashboardIndex,
  updateDashboardIndexEntry,
  deleteDashboardIndexEntry,
} from "@/lib/db/dashboard-index";
import { getSiteConfig } from "@/lib/db/site-configs";

type Entry = DashboardIndex["sites"][number];

function entry(domain: string, over: Partial<Entry> = {}): Entry {
  return {
    domain,
    staging_branch: `staging/${domain}`,
    status: "Staging",
    custom_domain: null,
    ...over,
  } as unknown as Entry;
}

function setGit(sites: Entry[], deleted: DashboardIndex["deleted"] = []): void {
  git.index = { sites, deleted } as DashboardIndex;
}

function setMongo(sites: Entry[]): void {
  vi.mocked(getDashboardIndex).mockResolvedValue({ sites, deleted: [] } as DashboardIndex);
}

/** Domains that have a site config (everything else has none). */
function withConfigs(...domains: string[]): void {
  vi.mocked(getSiteConfig).mockImplementation(
    (async (d: string) => (domains.includes(d) ? { domain: d } : null)) as unknown as typeof getSiteConfig,
  );
}

describe("syncDomainsFromCloudflare", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    git.conflicts = [];
    git.writes = 0;
    git.message = "";
    vi.mocked(listDomainsWithPagesInfo).mockResolvedValue([]);
    withConfigs();
  });

  describe("MongoDB dual-write", () => {
    it("mirrors a status change to MongoDB (stuck-Ready site heals in the UI, not just git)", async () => {
      const dogs = entry("dogslabs", { status: "Ready", custom_domain: "dogslabs.com" });
      setGit([dogs]);
      setMongo([dogs]);

      await syncDomainsFromCloudflare();

      expect(git.writes).toBe(1);
      expect(git.index.sites[0]!.status).toBe("Live");
      expect(updateDashboardIndexEntry).toHaveBeenCalledWith(
        "dogslabs",
        expect.objectContaining({ status: "Live" }),
      );
    });

    it("mirrors orphan removal to MongoDB", async () => {
      const ghost = entry("ghost-site", { staging_branch: null });
      setGit([ghost]);
      setMongo([ghost]);

      await syncDomainsFromCloudflare();

      expect(git.index.sites).toEqual([]);
      expect(deleteDashboardIndexEntry).toHaveBeenCalledWith("ghost-site");
    });

    it("does not write Git or touch MongoDB when nothing changed", async () => {
      const dogs = entry("dogslabs", { status: "Live", custom_domain: "dogslabs.com" });
      setGit([dogs]);
      setMongo([dogs]);

      await syncDomainsFromCloudflare();

      expect(git.writes).toBe(0);
      expect(updateDashboardIndexEntry).not.toHaveBeenCalled();
      expect(deleteDashboardIndexEntry).not.toHaveBeenCalled();
    });
  });

  describe("never overwrites other changes to dashboard-index.yaml", () => {
    it("keeps a site that is in Git but not yet in MongoDB", async () => {
      const dogs = entry("dogslabs", { status: "Ready", custom_domain: "dogslabs.com" });
      const brandNew = entry("brandnew", { status: "Staging", ob_epid: "epid-new" });
      setGit([dogs, brandNew]);
      setMongo([dogs]);
      withConfigs("dogslabs", "brandnew");

      await syncDomainsFromCloudflare();

      expect(git.writes).toBe(1);
      expect(git.index.sites.map((s) => s.domain)).toEqual(["dogslabs", "brandnew"]);
      expect(git.index.sites[1]).toEqual(brandNew);
    });

    it("keeps Git's fields instead of MongoDB's copy of an entry", async () => {
      const gitDogs = entry("dogslabs", {
        status: "Ready",
        custom_domain: "dogslabs.com",
        ob_epid: "from-git",
      });
      setGit([gitDogs]);
      setMongo([{ ...gitDogs, ob_epid: "stale-mongo" }]);
      withConfigs("dogslabs");

      await syncDomainsFromCloudflare();

      expect(git.index.sites[0]).toMatchObject({ status: "Live", ob_epid: "from-git" });
    });

    it("keeps the trash list", async () => {
      const dogs = entry("dogslabs", { status: "Ready", custom_domain: "dogslabs.com" });
      const trashed = [{ domain: "oldsite", deleted_at: "2026-12-01T00:00:00Z" }] as unknown as DashboardIndex["deleted"];
      setGit([dogs], trashed);
      setMongo([dogs]);

      await syncDomainsFromCloudflare();

      expect(git.index.deleted).toEqual(trashed);
    });

    it("leaves alone a site added after the sync looked at the list", async () => {
      const dogs = entry("dogslabs", { status: "Ready", custom_domain: "dogslabs.com" });
      setGit([dogs]);
      setMongo([dogs]);
      // Someone adds "latecomer" (no config yet, no zone) just before the write.
      const latecomer = entry("latecomer", { staging_branch: null });
      vi.mocked(getSiteConfig).mockImplementation((async () => {
        git.index = { sites: [dogs, latecomer], deleted: [] } as unknown as DashboardIndex;
        return null;
      }) as unknown as typeof getSiteConfig);

      await syncDomainsFromCloudflare();

      expect(git.index.sites.map((s) => s.domain)).toEqual(["dogslabs", "latecomer"]);
      expect(deleteDashboardIndexEntry).not.toHaveBeenCalled();
    });

    it("re-applies on a fresh copy after a conflict, and mirrors only what was finally written", async () => {
      const ready = entry("dogslabs", { status: "Ready", custom_domain: "dogslabs.com" });
      setGit([ready]);
      setMongo([ready]);
      // First attempt sees the old version; meanwhile someone else already fixed it.
      git.conflicts = [{ sites: [ready], deleted: [] } as unknown as DashboardIndex];
      git.index = {
        sites: [entry("dogslabs", { status: "Live", custom_domain: "dogslabs.com" })],
        deleted: [],
      } as unknown as DashboardIndex;

      await syncDomainsFromCloudflare();

      expect(git.writes).toBe(0);
      expect(updateDashboardIndexEntry).not.toHaveBeenCalled();
    });
  });
});
