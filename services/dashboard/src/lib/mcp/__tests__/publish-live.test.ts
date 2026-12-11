// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("@/lib/mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

vi.mock("../audit", () => ({
  writeAudit: vi.fn(async () => undefined),
  listAudit: vi.fn(async () => []),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const index = {
  sites: [
    { domain: "wagnotes", custom_domain: "wagnotes.com", status: "Live", vertical: "Pets", staging_branch: "staging/wagnotes" },
    { domain: "cooknest", custom_domain: null, status: "Staging", vertical: "Food", staging_branch: "staging/cooknest" },
    { domain: "fitpulse", custom_domain: null, status: "Staging", vertical: "Health", staging_branch: "staging/fitpulse" },
    { domain: "nobranch", custom_domain: null, status: "Staging", vertical: "Food", staging_branch: null },
    { domain: "gonelive", custom_domain: "gonelive.com", status: "Staging", vertical: "Food", staging_branch: "staging/gonelive" },
    { domain: "gridnews", custom_domain: "gridnews.com", status: "Live", vertical: "News", staging_branch: "staging/gridnews" },
  ],
};
vi.mock("@/lib/db/dashboard-index", () => ({ getDashboardIndex: async (): Promise<unknown> => index }));

const READY_CONFIG = {
  groups: ["pets", "ready"],
  tracking: { ga4: "G-ABC123XYZ" },
  brief: { topics: ["Dog Health", "Cats"] },
};
let siteConfigs: Record<string, Record<string, unknown> | null> = {};
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: async (domain: string): Promise<unknown> => siteConfigs[domain] ?? null,
  listSiteConfigEntries: async (): Promise<unknown> => [],
}));

let orgConfig: Record<string, unknown> | null = null;
let groupConfigs: Record<string, Record<string, unknown>> = {};
vi.mock("@/lib/db/configs", () => ({
  getOrgConfig: async (): Promise<unknown> => orgConfig,
  getGroupConfig: async (id: string): Promise<unknown> => groupConfigs[id] ?? null,
}));

vi.mock("@/lib/db/articles", () => ({
  getArticlesMeta: async (): Promise<unknown> => [],
  getArticleMeta: async (): Promise<unknown> => null,
}));
vi.mock("@/lib/pending-scan", () => ({ comparePendingForSite: vi.fn() }));
vi.mock("@/lib/pipeline-reads", () => ({
  PipelineReadError: class PipelineReadError extends Error {},
  getAgentUrl: (): string => "http://pipeline.test",
  loadAllSiteChecks: vi.fn(),
  loadAllSiteStats: vi.fn(),
  loadJob: vi.fn(),
  loadQueueJobs: vi.fn(),
  loadSiteChecks: vi.fn(),
  loadSiteCosts: vi.fn(),
  loadSiteStats: vi.fn(),
}));

vi.mock("@/lib/site-domain", () => ({ goLiveCore: vi.fn(async () => ({ status: "Ready" })) }));
vi.mock("@/lib/publish-staging", () => ({ publishStagingToProductionCore: vi.fn(async () => undefined) }));

vi.mock("../locks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../locks")>();
  return { ...actual, withLock: vi.fn(actual.withLock) };
});

vi.mock("../tools/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/read")>();
  return { ...actual, computeTopicCoverage: vi.fn(), loadArticles: vi.fn(async () => []) };
});

import { writeAudit } from "../audit";
import { comparePendingForSite } from "@/lib/pending-scan";
import { goLiveCore } from "@/lib/site-domain";
import { publishStagingToProductionCore } from "@/lib/publish-staging";
import { computeTopicCoverage, loadArticles, type TopicCoverage } from "../tools/read";
import { GOLIVE_TOOLS } from "../tools/golive";
import { getMcpJob, resetJobsForTests } from "../jobs";
import { LOCK_BUSY_MESSAGE, withLock } from "../locks";
import { UserError } from "../define-tool";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import type { McpCtx } from "../define-tool";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of GOLIVE_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: T; text: string }> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = res.content[0];
  const text = first && first.type === "text" ? first.text : "";
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { isError: res.isError === true, data: data as T, text };
}

function coverage(counts: Record<string, number>): TopicCoverage {
  const topics = Object.entries(counts).map(([topic, count]) => ({ topic, count, ok: count >= 3 }));
  return { total: topics.reduce((n, t) => n + t.count, 0), topics, untagged: 0, hidden: 0 };
}

const coverageMock = vi.mocked(computeTopicCoverage);
const compareMock = vi.mocked(comparePendingForSite);

async function waitForJob(jobId: string, status: string): Promise<void> {
  await vi.waitFor(async () => expect((await getMcpJob(jobId, editor)).status).toBe(status));
}

beforeEach(() => {
  resetRateLimitForTests();
  resetMcpIndexesForTests();
  fake.cols.clear();
  siteConfigs = { wagnotes: READY_CONFIG, cooknest: READY_CONFIG, fitpulse: READY_CONFIG, gonelive: READY_CONFIG };
  orgConfig = null;
  groupConfigs = {};
  coverageMock.mockReset();
  coverageMock.mockResolvedValue(coverage({ "Dog Health": 3, Cats: 4 }));
  compareMock.mockReset();
  compareMock.mockResolvedValue({
    files: [
      { filename: "sites/wagnotes/articles/new-post.md", status: "added" },
      { filename: "sites/wagnotes/site.yaml", status: "modified" },
    ],
    added: 1,
    modified: 1,
    removed: 0,
    deletedArticles: [],
    truncated: false,
  });
  vi.mocked(goLiveCore).mockClear();
  vi.mocked(publishStagingToProductionCore).mockClear();
  vi.mocked(writeAudit).mockClear();
  vi.mocked(withLock).mockClear();
  vi.stubEnv("GITHUB_TOKEN", "test-placeholder");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetJobsForTests();
});

describe("registration", () => {
  it("registers the three go-live tools; only publish_live is destructive", async () => {
    const c = await connect(editor);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["pending_changes", "publish_live", "verify_live"]);
    for (const t of tools) {
      const sentences = (t.description ?? "").split(/(?<=\.)\s+/).filter(Boolean);
      expect(sentences.length, t.name).toBeLessThanOrEqual(2);
      expect(t.annotations?.destructiveHint, t.name).toBe(t.name === "publish_live");
    }
  });

  it("publish_live needs editor; the reads are open to viewers", async () => {
    const c = await connect(viewer);
    const r = await call(c, "publish_live", { site: "wagnotes" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Your access is view-only");
    const p = await call(c, "pending_changes", { site: "wagnotes" });
    expect(p.isError).toBe(false);
  });
});

describe("pending_changes", () => {
  it("lists the staging files waiting to go live", async () => {
    const c = await connect(viewer);
    const { data } = await call(c, "pending_changes", { site: "wagnotes.com" });
    expect(data).toEqual({
      has_changes: true,
      files: [
        { path: "sites/wagnotes/articles/new-post.md", status: "added" },
        { path: "sites/wagnotes/site.yaml", status: "modified" },
      ],
    });
    expect(compareMock).toHaveBeenCalledWith(expect.anything(), "wagnotes", "staging/wagnotes");
  });

  it("a failed compare is a plain message", async () => {
    compareMock.mockRejectedValue(new Error("GitHub 502 secret detail"));
    const c = await connect(viewer);
    const r = await call(c, "pending_changes", { site: "wagnotes" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("secret detail");
    expect(r.text).toMatch(/compare/i);
  });
});

describe("publish_live checks", () => {
  it("refuses a site with a short topic, naming the topic and how to fix it", async () => {
    coverageMock.mockResolvedValue(coverage({ "Dog Health": 3, Cats: 0 }));
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "cooknest" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cats");
    expect(r.text).toMatch(/fill_topics|generate_dedicated_article/);
    expect(r.text).not.toContain("Dog Health");
    expect(coverageMock).toHaveBeenCalledWith(expect.objectContaining({ domain: "cooknest" }), 3, "staging");
  });

  it("with override_checks: ['topics'] the dry run passes and the audit input carries the override", async () => {
    coverageMock.mockResolvedValue(coverage({ "Dog Health": 3, Cats: 0 }));
    const c = await connect(editor);
    const { isError, data } = await call<{
      dry_run: boolean;
      will: string;
      confirm_token: string;
      checks: Array<{ name: string; ok: boolean; overridden?: boolean }>;
    }>(c, "publish_live", { site: "cooknest", override_checks: ["topics"] });
    expect(isError).toBe(false);
    expect(data.dry_run).toBe(true);
    expect(data.will).toBe("Make cooknest Ready");
    expect(data.confirm_token).toMatch(/^atl_cf_/);
    expect(data.checks.find((x) => x.name === "topics")).toMatchObject({ ok: false, overridden: true });
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: "publish_live",
        ok: true,
        input: expect.objectContaining({ site: "cooknest", override_checks: ["topics"] }),
      }),
    );
    expect(goLiveCore).not.toHaveBeenCalled();
  });

  it("with no GA and no ready group, both are listed", async () => {
    siteConfigs.cooknest = { groups: ["food"], brief: { topics: ["Dog Health", "Cats"] } };
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "cooknest" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/GA4/);
    expect(r.text).toMatch(/ready/);
    expect(r.text).toContain("override_checks");
  });

  it("an override only covers the checks it names", async () => {
    siteConfigs.cooknest = { groups: ["food"], brief: { topics: ["Dog Health", "Cats"] } };
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "cooknest", override_checks: ["ga4"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/ready/);
    expect(r.text).not.toMatch(/GA4 id/);
  });

  it("a GA4 id inherited from a group counts", async () => {
    siteConfigs.cooknest = { groups: ["food", "ready"], brief: { topics: ["Dog Health", "Cats"] } };
    groupConfigs = { food: { tracking: { ga4: "G-GROUP12345" } } };
    const c = await connect(editor);
    const { isError, data } = await call<{ checks: Array<{ name: string; ok: boolean; detail: string }> }>(
      c,
      "publish_live",
      { site: "cooknest" },
    );
    expect(isError).toBe(false);
    expect(data.checks.find((x) => x.name === "ga4")).toMatchObject({ ok: true });
    expect(data.checks.find((x) => x.name === "ga4")?.detail).toContain("group food");
  });

  it("a site with no menu topics fails the topics check", async () => {
    coverageMock.mockResolvedValue(coverage({}));
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "cooknest" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/no menu topics/i);
  });
});

describe("publish_live actions", () => {
  async function dryRun(c: Client, args: Record<string, unknown>): Promise<string> {
    const { data, isError, text } = await call<{ confirm_token: string }>(c, "publish_live", args);
    expect(isError, text).toBe(false);
    return data.confirm_token;
  }

  it("a Staging site with a token runs goLiveCore in a background job", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest" });
    const { isError, data } = await call<{ job_id: string; note: string }>(c, "publish_live", {
      site: "cooknest",
      confirm_token: token,
    });
    expect(isError).toBe(false);
    expect(data.job_id).toMatch(/^mcpjob_/);
    expect(data.note).toContain("get_job");
    await waitForJob(data.job_id, "done");
    expect(goLiveCore).toHaveBeenCalledWith("cooknest");
    expect(publishStagingToProductionCore).not.toHaveBeenCalled();
    const job = await getMcpJob(data.job_id, editor);
    expect(job.steps.map((s) => s.name)).toEqual(["publish"]);
    expect(job.result).toMatchObject({ site: "cooknest", status: "Ready" });
  });

  it("a Live site dry-runs the pending count and publishes with publishStagingToProductionCore", async () => {
    const c = await connect(editor);
    const { data: dry } = await call<{ will: string; confirm_token: string }>(c, "publish_live", { site: "wagnotes" });
    expect(dry.will).toBe("Apply 2 staging changes to the live site");
    const { data } = await call<{ job_id: string }>(c, "publish_live", {
      site: "wagnotes",
      confirm_token: dry.confirm_token,
    });
    await waitForJob(data.job_id, "done");
    expect(publishStagingToProductionCore).toHaveBeenCalledWith("wagnotes");
    expect(goLiveCore).not.toHaveBeenCalled();
  });

  it("a Staging site that already has a custom domain dry-runs 'Make <site> Live'", async () => {
    const c = await connect(editor);
    const { data } = await call<{ will: string }>(c, "publish_live", { site: "gonelive" });
    expect(data.will).toBe("Make gonelive Live");
  });

  it("a Live site without the ready group, GA or full topics publishes with no override; the checks are information only", async () => {
    siteConfigs.wagnotes = { groups: ["atl"], brief: { topics: ["Dog Health", "Cats"] } };
    coverageMock.mockResolvedValue(coverage({ "Dog Health": 3, Cats: 0 }));
    const c = await connect(editor);
    const { isError, text, data: dry } = await call<{
      will: string;
      confirm_token: string;
      checks_note: string;
      checks: Array<{ name: string; ok: boolean; overridden?: boolean }>;
    }>(c, "publish_live", { site: "wagnotes" });
    expect(isError, text).toBe(false);
    expect(dry.will).toBe("Apply 2 staging changes to the live site");
    expect(dry.checks.map((x) => [x.name, x.ok])).toEqual([
      ["topics", false],
      ["ga4", false],
      ["ready_group", false],
    ]);
    expect(dry.checks.some((x) => x.overridden)).toBe(false);
    expect(dry.checks_note).toMatch(/information only/i);
    const { data } = await call<{ job_id: string }>(c, "publish_live", { site: "wagnotes", confirm_token: dry.confirm_token });
    await waitForJob(data.job_id, "done");
    expect(publishStagingToProductionCore).toHaveBeenCalledWith("wagnotes");
  });

  it("on a Live site, a check that throws becomes 'couldn't evaluate' and never fails the call", async () => {
    coverageMock.mockRejectedValue(new Error("mongo down"));
    const c = await connect(editor);
    const { isError, text, data } = await call<{
      confirm_token: string;
      checks: Array<{ name: string; ok: boolean; note?: string }>;
    }>(c, "publish_live", { site: "wagnotes" });
    expect(isError, text).toBe(false);
    expect(data.checks).toEqual([
      expect.objectContaining({ name: "topics", ok: false, note: "couldn't evaluate" }),
      expect.objectContaining({ name: "ga4", ok: false, note: "couldn't evaluate" }),
      expect.objectContaining({ name: "ready_group", ok: false, note: "couldn't evaluate" }),
    ]);
    const confirmed = await call<{ job_id: string }>(c, "publish_live", { site: "wagnotes", confirm_token: data.confirm_token });
    expect(confirmed.isError, confirmed.text).toBe(false);
    await waitForJob(confirmed.data.job_id, "done");
    expect(publishStagingToProductionCore).toHaveBeenCalledWith("wagnotes");
  });

  it("on a Live site the checks are not evaluated again at confirm time", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, { site: "wagnotes" });
    expect(coverageMock).toHaveBeenCalledTimes(1);
    const { data } = await call<{ job_id: string }>(c, "publish_live", { site: "wagnotes", confirm_token: token });
    await waitForJob(data.job_id, "done");
    expect(coverageMock).toHaveBeenCalledTimes(1);
  });

  it("on a Staging site a check that throws still fails the call (gating unchanged)", async () => {
    coverageMock.mockRejectedValue(new Error("mongo down"));
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "cooknest" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain("mongo down");
  });

  it("the publish step holds the per-site lock", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest" });
    const { data } = await call<{ job_id: string }>(c, "publish_live", { site: "cooknest", confirm_token: token });
    await waitForJob(data.job_id, "done");
    expect(withLock).toHaveBeenCalledWith("publish:cooknest", 10 * 60_000, expect.any(Function), { waitMs: 60_000 });
  });

  it("a busy lock fails the job with a resume hint and doesn't publish", async () => {
    vi.mocked(withLock).mockRejectedValueOnce(new UserError(LOCK_BUSY_MESSAGE));
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest" });
    const { data } = await call<{ job_id: string }>(c, "publish_live", { site: "cooknest", confirm_token: token });
    await waitForJob(data.job_id, "failed");
    const job = await getMcpJob(data.job_id, editor);
    expect(job.error).toBe("Another publish of cooknest is running; resume this job in a minute with resume_job.");
    expect(goLiveCore).not.toHaveBeenCalled();
  });

  it("a Live site with nothing pending is refused at the dry run", async () => {
    compareMock.mockResolvedValue({ files: [], added: 0, modified: 0, removed: 0, deletedArticles: [], truncated: false });
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "wagnotes" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/no staging changes/i);
  });

  it("a reused token is refused and nothing runs twice", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest" });
    const first = await call<{ job_id: string }>(c, "publish_live", { site: "cooknest", confirm_token: token });
    await waitForJob(first.data.job_id, "done");
    const again = await call(c, "publish_live", { site: "cooknest", confirm_token: token });
    expect(again.isError).toBe(true);
    expect(again.text).toBe("That confirmation expired or doesn't match. Ask again.");
    expect(goLiveCore).toHaveBeenCalledTimes(1);
  });

  it("a token from another site is refused", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest" });
    const r = await call(c, "publish_live", { site: "fitpulse", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("That confirmation expired or doesn't match. Ask again.");
    expect(goLiveCore).not.toHaveBeenCalled();
  });

  it("a token with changed override_checks is refused", async () => {
    coverageMock.mockResolvedValue(coverage({ "Dog Health": 3, Cats: 0 }));
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest", override_checks: ["topics"] });
    const r = await call(c, "publish_live", {
      site: "cooknest",
      override_checks: ["topics", "ga4"],
      confirm_token: token,
    });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("That confirmation expired or doesn't match. Ask again.");
    expect(goLiveCore).not.toHaveBeenCalled();
  });

  it("the checks run again with the token: a site that fell short since the dry run is refused", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, { site: "cooknest" });
    coverageMock.mockResolvedValue(coverage({ "Dog Health": 3, Cats: 1 }));
    const r = await call(c, "publish_live", { site: "cooknest", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Cats");
    expect(goLiveCore).not.toHaveBeenCalled();
  });

  it("a site with no staging branch is refused", async () => {
    const c = await connect(editor);
    const r = await call(c, "publish_live", { site: "nobranch" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no staging branch");
  });
});

describe("verify_live", () => {
  it("needs a custom domain", async () => {
    const c = await connect(viewer);
    const r = await call(c, "verify_live", { site: "cooknest" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/custom domain/);
  });

  it("checks the homepage, the newest live article, the first topic's page and the GA island", async () => {
    vi.mocked(loadArticles).mockResolvedValue([
      { slug: "old-post", status: "published", publishDate: "2026-11-01" },
      { slug: "newest-post", status: "published", publishDate: "2026-12-01" },
      { slug: "draft-post", status: "draft", publishDate: "2026-12-10" },
    ] as Awaited<ReturnType<typeof loadArticles>>);
    const island = "/_server-islands/PixelLoader?e=x&p=&s=";
    const pages: Record<string, string> = {
      "https://wagnotes.com/": `<script type="module">let response = await fetch('${island}', { headers });</script>`,
      "https://wagnotes.com/newest-post": "ok",
      "https://wagnotes.com/category/dog-health": "ok",
      [`https://wagnotes.com${island}`]: "gtag('config', 'G-ABC123XYZ')",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string): Promise<Response> =>
        pages[String(u)] !== undefined ? new Response(pages[String(u)], { status: 200 }) : new Response("", { status: 404 }),
      ),
    );
    const c = await connect(viewer);
    const { isError, data } = await call<{ all_ok: boolean; checks: Array<{ name: string; url: string; ok: boolean }> }>(
      c,
      "verify_live",
      { site: "wagnotes" },
    );
    expect(isError).toBe(false);
    expect(data.all_ok).toBe(true);
    expect(data.checks.map((x) => x.url)).toEqual([
      "https://wagnotes.com/",
      "https://wagnotes.com/newest-post",
      "https://wagnotes.com/category/dog-health",
      `https://wagnotes.com${island}`,
    ]);
    expect(loadArticles).toHaveBeenCalledWith(expect.objectContaining({ domain: "wagnotes" }), "live");
  });

  it("a Grid site checks a pool story at /story/… and its first topic pill at /topic/<slug>", async () => {
    siteConfigs.gridnews = {
      groups: ["news"],
      theme: { template: "grid" },
      grid: { topics: [{ label: "Food & Drink" }, { label: "Travel" }] },
    };
    groupConfigs = { news: { tracking: { ga4: "G-GRID12345" } } };
    const island = "/_server-islands/PixelLoader?e=x&p=&s=";
    const pages: Record<string, string> = {
      "https://gridnews.com/": `<script type="module">let response = await fetch('${island}', { headers });</script>`,
      "https://gridnews.com/api/pool": JSON.stringify({ items: [{ site: "cooknest", slug: "easy-pasta", pills: [] }] }),
      "https://gridnews.com/story/cooknest/easy-pasta": "ok",
      "https://gridnews.com/topic/food-and-drink": "ok",
      [`https://gridnews.com${island}`]: "gtag('config', 'G-GRID12345')",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string): Promise<Response> =>
        pages[String(u)] !== undefined ? new Response(pages[String(u)], { status: 200 }) : new Response("", { status: 404 }),
      ),
    );
    vi.mocked(loadArticles).mockClear();
    const c = await connect(viewer);
    const { data } = await call<{ all_ok: boolean; checks: Array<{ url: string }> }>(c, "verify_live", { site: "gridnews" });
    expect(data.checks.map((x) => x.url)).toEqual([
      "https://gridnews.com/",
      "https://gridnews.com/story/cooknest/easy-pasta",
      "https://gridnews.com/topic/food-and-drink",
      `https://gridnews.com${island}`,
    ]);
    expect(data.all_ok).toBe(true);
    expect(loadArticles).not.toHaveBeenCalled();
  });
});
