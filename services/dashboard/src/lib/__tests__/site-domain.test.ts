import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashboardIndex, DashboardSiteEntry } from "@/types/dashboard";
import { api, commitIndex, repo, repoIndex, resetFakeRepo } from "./helpers/fake-index-repo";

/**
 * Session-free cores for zones, attach, detach and go-live. The cores never
 * read the session; the actions check the role and delegate. The index writes
 * run the real `lib/github.ts` compare-and-swap loop against an in-memory
 * GitHub (helpers/fake-index-repo.ts): the Mongo-backed read only validates,
 * the write applies the change to a fresh Git read and retries on 409/422.
 */

const authMock = vi.fn(async (): Promise<never> => {
  throw new Error("auth() must not be called by a core");
});
vi.mock("@/lib/auth", () => ({ auth: () => authMock() }));
vi.mock("@/lib/db/auth-gate-events", () => ({ isGatePaused: vi.fn(async () => false) }));
vi.mock("@/lib/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/access")>();
  return { ...actual, requireRole: vi.fn(actual.requireRole) };
});

vi.mock("@octokit/rest", async () => (await import("./helpers/fake-index-repo")).octokitModule);
vi.mock("@octokit/plugin-retry", () => ({ retry: {} }));
vi.mock("@octokit/plugin-throttling", () => ({ throttling: {} }));

const dbIndex = vi.hoisted(() => ({ read: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: (...a: unknown[]) => dbIndex.read(...a),
  upsertDashboardIndexEntry: vi.fn().mockResolvedValue(undefined),
  updateDashboardIndexEntry: (...a: unknown[]) => dbIndex.update(...a),
}));
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: vi.fn().mockResolvedValue(null),
  upsertSiteConfig: vi.fn().mockResolvedValue(undefined),
}));

const cf = vi.hoisted(() => ({
  listZones: vi.fn(),
  registerWorkerCustomDomain: vi.fn(),
  deregisterWorkerCustomDomain: vi.fn(),
  putKVEntry: vi.fn(),
  deleteKVEntry: vi.fn(),
}));
vi.mock("@/lib/cloudflare", () => ({
  listZones: (...a: unknown[]) => cf.listZones(...a),
  registerWorkerCustomDomain: (...a: unknown[]) => cf.registerWorkerCustomDomain(...a),
  deregisterWorkerCustomDomain: (...a: unknown[]) => cf.deregisterWorkerCustomDomain(...a),
  deleteConflictingDnsRecords: vi.fn(),
  putKVEntry: (...a: unknown[]) => cf.putKVEntry(...a),
  deleteKVEntry: (...a: unknown[]) => cf.deleteKVEntry(...a),
  getKVEntry: vi.fn().mockResolvedValue(null),
  listKVKeys: vi.fn().mockResolvedValue([]),
  bulkPutKV: vi.fn(),
  bulkDeleteKV: vi.fn(),
  deleteR2Objects: vi.fn(),
}));
vi.mock("@/lib/domains-dashboard", () => ({ fetchBlacklistedDomains: vi.fn().mockResolvedValue(new Set(["badzone.com"])) }));
vi.mock("@/lib/hidden-domains", () => ({ readHiddenDomains: vi.fn().mockResolvedValue(new Set(["hiddenzone.com"])) }));
vi.mock("@/lib/email-routing", () => ({ enableEmailRouting: vi.fn(), createEmailRoutingRule: vi.fn() }));
const extras = vi.hoisted(() => ({
  report: {
    www: { hostname: "www.trailnotes.com", state: "added", detail: "Added www.trailnotes.com to atl-sites-workers-manager." },
    en: { hostname: "en.trailnotes.com", state: "already_there", project: "cf-static-mkt-2", detail: "en.trailnotes.com is already on cf-static-mkt-2 (active)." },
    warnings: [],
  },
  ensure: vi.fn(),
}));
vi.mock("@/lib/extra-hostnames", () => ({ ensureExtraHostnames: (...a: unknown[]) => extras.ensure(...a) }));
vi.mock("@/lib/publish-staging", () => ({
  publishSiteToMain: vi.fn().mockResolvedValue([]),
  cleanupDeletedArticles: vi.fn().mockResolvedValue(undefined),
  publishStagingToProductionCore: vi.fn(),
}));
vi.mock("@/lib/remove-background", () => ({ removeBackground: vi.fn() }));
vi.mock("@/lib/favicon-extractor", () => ({ extractFaviconFromLogo: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import {
  attachCustomDomainCore,
  detachCustomDomainCore,
  getAvailableZonesCore,
  goLiveCore,
} from "../site-domain";
import { attachCustomDomain, getAvailableZones, goLive } from "@/actions/wizard";
import { requireRole } from "@/lib/access";
import { invalidateTreeCache } from "@/lib/github";

function site(overrides: Partial<DashboardSiteEntry> = {}): DashboardSiteEntry {
  return {
    domain: "trailnotes",
    company: "ATL",
    vertical: "Travel",
    status: "Ready",
    custom_domain: null,
    zone_id: null,
    staging_branch: "staging/trailnotes",
    worker_pending_dns: true,
    last_updated: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as DashboardSiteEntry;
}

/** The same index in Mongo (validation read) and in Git (the write's read). */
function setIndex(sites: DashboardSiteEntry[]): void {
  dbIndex.read.mockResolvedValue({ sites: structuredClone(sites), deleted: [] });
  resetFakeRepo({ sites: structuredClone(sites), deleted: [] });
}

/** Another writer commits `change` right after our first Git read. */
function otherWriterAfterFirstRead(change: (index: DashboardIndex) => void): void {
  const realRead = api.getContent.getMockImplementation()!;
  let first = true;
  api.getContent.mockImplementation(async (args: unknown) => {
    const res = await realRead(args);
    if (first) {
      first = false;
      const idx = repoIndex();
      change(idx);
      commitIndex(idx);
    }
    return res;
  });
}

const gitSite = (domain = "trailnotes"): DashboardSiteEntry | undefined =>
  repoIndex().sites.find((s) => s.domain === domain);

const savedEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  invalidateTreeCache();
  process.env.AUTH_GATE_MODE = "enforce";
  dbIndex.update.mockResolvedValue(undefined);
  cf.registerWorkerCustomDomain.mockResolvedValue({ id: "cd-1" });
  extras.ensure.mockResolvedValue(extras.report);
  cf.deregisterWorkerCustomDomain.mockResolvedValue(undefined);
  cf.putKVEntry.mockResolvedValue(undefined);
  cf.deleteKVEntry.mockResolvedValue(undefined);
  setIndex([site()]);
});
afterEach(() => {
  process.env = { ...savedEnv };
  vi.useRealTimers();
});

describe("cores never read the session", () => {
  it("getAvailableZonesCore lists active, unused, allowed zones", async () => {
    dbIndex.read.mockResolvedValue({ sites: [site({ domain: "other", custom_domain: "usedzone.com" })] });
    cf.listZones
      .mockResolvedValueOnce([
        { name: "freezone.com", id: "z1", status: "active" },
        { name: "usedzone.com", id: "z2", status: "active" },
        { name: "badzone.com", id: "z3", status: "active" },
        { name: "pendingzone.com", id: "z4", status: "pending" },
      ])
      .mockResolvedValueOnce([
        { name: "hiddenzone.com", id: "z5", status: "active" },
        { name: "freezone.com", id: "z1", status: "active" },
      ]);

    expect(await getAvailableZonesCore()).toEqual([{ domain: "freezone.com", zoneId: "z1" }]);
    expect(requireRole).not.toHaveBeenCalled();
    expect(authMock).not.toHaveBeenCalled();
  });

  it("goLiveCore returns Ready for a site with no custom domain and Live for one with", async () => {
    expect(await goLiveCore("trailnotes")).toEqual({ status: "Ready" });
    expect(gitSite()!.status).toBe("Ready");

    setIndex([site({ custom_domain: "trailnotes.com", status: "Live" })]);
    expect(await goLiveCore("trailnotes")).toEqual({ status: "Live" });
    expect(gitSite()!.status).toBe("Live");
    expect(dbIndex.update).toHaveBeenLastCalledWith("trailnotes", { status: "Live" });
    expect(authMock).not.toHaveBeenCalled();
  });

  it("attachCustomDomainCore attaches without reading the session", async () => {
    expect(await attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1")).toEqual({
      success: true,
      extras: extras.report,
    });
    expect(cf.registerWorkerCustomDomain).toHaveBeenCalledWith("trailnotes.com", "zone-1", "trailnotes");
    // www. and en. are checked last, after the root is registered.
    expect(extras.ensure).toHaveBeenCalledWith("trailnotes.com", "zone-1", "trailnotes");
    expect(gitSite()).toMatchObject({ custom_domain: "trailnotes.com", zone_id: "zone-1", status: "Live", worker_pending_dns: false });
    expect(authMock).not.toHaveBeenCalled();
    expect(requireRole).not.toHaveBeenCalled();
  });

  it("detachCustomDomainCore detaches without reading the session", async () => {
    setIndex([site({ custom_domain: "trailnotes.com", status: "Live", worker_pending_dns: false })]);
    expect(await detachCustomDomainCore("trailnotes")).toEqual({ success: true });
    expect(cf.deregisterWorkerCustomDomain).toHaveBeenCalledWith("trailnotes.com", "trailnotes");
    expect(gitSite()).toMatchObject({ custom_domain: null, status: "Ready", worker_pending_dns: true });
    expect(authMock).not.toHaveBeenCalled();
  });
});

describe("the actions check the role and delegate", () => {
  it("enforce + no session: attach, zones and go-live reject before any work", async () => {
    authMock.mockResolvedValue(null as never);
    await expect(attachCustomDomain("trailnotes", "trailnotes.com", "zone-1")).rejects.toThrow("Not signed in");
    await expect(getAvailableZones()).rejects.toThrow("Not signed in");
    await expect(goLive("trailnotes")).rejects.toThrow("Not signed in");
    expect(vi.mocked(requireRole).mock.calls).toEqual([["editor"], ["viewer"], ["editor"]]);
    expect(dbIndex.read).not.toHaveBeenCalled();
    expect(cf.listZones).not.toHaveBeenCalled();
  });
});

describe("attach / detach index writes are compare-and-swap with retry", () => {
  it("attach writes from a fresh Git read, not the Mongo copy", async () => {
    // Git already has a site Mongo hasn't caught up with; the write must keep it.
    resetFakeRepo({ sites: [site(), site({ domain: "gitonly" })], deleted: [] });
    await attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1");
    expect(repoIndex().sites.map((s) => s.domain)).toEqual(["trailnotes", "gitonly"]);
    expect(api.createOrUpdateFileContents).toHaveBeenCalledWith(expect.objectContaining({ sha: "v0" }));
  });

  it("attach: a write between our read and write is kept (409 → re-read → re-apply)", async () => {
    otherWriterAfterFirstRead((idx) => idx.sites.push(site({ domain: "newcomer", status: "Staging" })));

    await attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1");

    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(2);
    expect(repoIndex().sites.map((s) => s.domain)).toEqual(["trailnotes", "newcomer"]);
    expect(gitSite()).toMatchObject({ custom_domain: "trailnotes.com", zone_id: "zone-1", status: "Live", worker_pending_dns: false });
  });

  it("attach: a clash that appears only on the retry's fresh read throws and registers nothing", async () => {
    otherWriterAfterFirstRead((idx) => idx.sites.push(site({ domain: "rival", custom_domain: "trailnotes.com", status: "Live" })));

    await expect(attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1")).rejects.toThrow(
      'Custom domain "trailnotes.com" is already attached to site "rival".',
    );
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(1); // the refused first write only
    expect(gitSite()).toMatchObject({ custom_domain: null, status: "Ready" });
    expect(cf.registerWorkerCustomDomain).not.toHaveBeenCalled();
    expect(cf.putKVEntry).not.toHaveBeenCalled();
    expect(dbIndex.update).not.toHaveBeenCalled();
  });

  it("attach: gives up after 4 retries and rethrows, registering nothing", async () => {
    vi.useFakeTimers();
    repo.failNextWrites = 99;
    const result = expect(attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1")).rejects.toThrow("does not match");
    await vi.runAllTimersAsync();
    await result;
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(5);
    expect(cf.registerWorkerCustomDomain).not.toHaveBeenCalled();
  });

  it("attach: a non-conflict client error (4xx) is not retried", async () => {
    repo.failNextWrites = 1;
    repo.failStatus = 403;
    await expect(attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1")).rejects.toThrow("does not match");
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(1);
  });

  it("attach: a transient GitHub 5xx on the index write is retried", async () => {
    repo.failNextWrites = 1;
    repo.failStatus = 502;
    await attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1");
    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(2);
  });

  it("attach rollback: restores the previous state on a fresh read, keeping a concurrent write", async () => {
    cf.registerWorkerCustomDomain.mockImplementation(async () => {
      // While Cloudflare is being called, another writer adds a site.
      const idx = repoIndex();
      idx.sites.push(site({ domain: "newcomer" }));
      commitIndex(idx);
      throw new Error("403 Forbidden");
    });

    await expect(attachCustomDomainCore("trailnotes", "trailnotes.com", "zone-1")).rejects.toThrow(/Failed to register/);

    expect(repoIndex().sites.map((s) => s.domain)).toEqual(["trailnotes", "newcomer"]);
    expect(gitSite()).toMatchObject({ custom_domain: null, status: "Ready", zone_id: null, worker_pending_dns: true });
    const lastCommit = api.createOrUpdateFileContents.mock.calls.at(-1)![0] as { message: string };
    expect(lastCommit.message).toContain("rollback");
    // A failed attach never touches www. or en.
    expect(extras.ensure).not.toHaveBeenCalled();
  });

  it("attach: a site whose folder equals the custom domain is not spliced out as a dupe", async () => {
    setIndex([site({ domain: "trailnotes.com" })]);
    await attachCustomDomainCore("trailnotes.com", "trailnotes.com", "zone-1");
    expect(repoIndex().sites).toHaveLength(1);
    expect(gitSite("trailnotes.com")).toMatchObject({ custom_domain: "trailnotes.com", status: "Live" });
  });

  it("attach: a placeholder dupe entry is still merged (zone absorbed, entry removed)", async () => {
    setIndex([site(), site({ domain: "trailnotes.com", zone_id: "zone-dupe", status: "Ready" })]);
    await attachCustomDomainCore("trailnotes", "trailnotes.com", "");
    expect(repoIndex().sites.map((s) => s.domain)).toEqual(["trailnotes"]);
    expect(gitSite()).toMatchObject({ zone_id: "zone-dupe" });
    expect(cf.registerWorkerCustomDomain).toHaveBeenCalledWith("trailnotes.com", "zone-dupe", "trailnotes");
  });

  it("detach: a write between our read and write is kept", async () => {
    setIndex([site({ custom_domain: "trailnotes.com", status: "Live" })]);
    otherWriterAfterFirstRead((idx) => idx.sites.push(site({ domain: "newcomer" })));

    await detachCustomDomainCore("trailnotes");

    expect(api.createOrUpdateFileContents).toHaveBeenCalledTimes(2);
    expect(repoIndex().sites.map((s) => s.domain)).toEqual(["trailnotes", "newcomer"]);
    expect(gitSite()).toMatchObject({ custom_domain: null, status: "Ready", worker_pending_dns: true });
    const lastCommit = api.createOrUpdateFileContents.mock.calls.at(-1)![0] as { message: string };
    expect(lastCommit.message).toBe("dashboard: detach trailnotes.com from trailnotes");
  });
});
