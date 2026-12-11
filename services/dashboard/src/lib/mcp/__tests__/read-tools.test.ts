// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

vi.mock("../audit", () => ({
  writeAudit: vi.fn(async () => undefined),
  listAudit: vi.fn(async () => []),
}));

const index = {
  sites: [
    { domain: "wagnotes", custom_domain: "wagnotes.com", status: "Live", vertical: "Pets", staging_branch: "staging/wagnotes" },
    { domain: "cooknest", custom_domain: null, status: "Staging", vertical: "Food", staging_branch: null },
  ],
};
vi.mock("@/lib/db/dashboard-index", () => ({ getDashboardIndex: async (): Promise<unknown> => index }));

const siteConfig = {
  groups: ["pets-group"],
  tracking: { ga4: "G-TEST123" },
  scripts_vars: { SECRET_KEY: "shh" },
  ads_txt: ["x"],
  brief: {
    topics_v2: [{ name: "Cats" }, { name: "Dogs" }, { name: "Puppy Care" }, { name: "Birds" }, { name: "Fish" }],
    schedule: { preferred_days: ["Monday", "Friday"], articles_per_week: 5 },
  },
};
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: async (d: string): Promise<unknown> => (d === "wagnotes" ? siteConfig : null),
  listSiteConfigEntries: async (): Promise<unknown> => [{ siteId: "wagnotes", config: siteConfig }],
}));

let articles: unknown[] = [];
/** When set, what the `main` branch returns (production keeps records only for staging). */
let mainArticles: unknown[] | null = null;
vi.mock("@/lib/db/articles", () => ({
  getArticlesMeta: async (_domain: string, branch: string): Promise<unknown> =>
    branch === "main" && mainArticles !== null ? mainArticles : articles,
}));
vi.mock("@/lib/pending-scan", () => ({ comparePendingForSite: vi.fn() }));
vi.mock("@/lib/pipeline-reads", () => ({
  PipelineReadError: class PipelineReadError extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
  loadAllSiteChecks: vi.fn(),
  loadAllSiteStats: vi.fn(),
  loadJob: vi.fn(),
  loadQueueJobs: vi.fn(),
  loadSiteChecks: vi.fn(),
  loadSiteCosts: vi.fn(),
  loadSiteStats: vi.fn(),
}));

vi.mock("../jobs", () => ({ getMcpJob: vi.fn() }));

import { listAudit } from "../audit";
import { getMcpJob } from "../jobs";
import { loadQueueJobs, loadJob, loadAllSiteStats, loadSiteStats, loadSiteCosts, PipelineReadError } from "@/lib/pipeline-reads";
import { READ_TOOLS, findRepeats, topicsOf, resetSiteStatsCacheForTests } from "../tools/read";
import { resetRateLimitForTests } from "../rate-limit";
import type { McpCtx } from "../define-tool";

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of READ_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

/** Parsed tool output; each test names the shape it expects. */
async function call<T = unknown>(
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
    /* error text, not JSON */
  }
  return { isError: res.isError === true, data: data as T, text };
}

interface SiteRow { site: string; groups: string[] }
interface Coverage { total: number; hidden: number; untagged: number; topics: Array<{ topic: string; count: number; ok: boolean }> }
interface Listing { articles: Array<{ slug: string }>; repeats: string[][] }
interface JobRef { jobId: string | null; site: string; count: number | null; topic: string | null }
interface Queue { waiting: JobRef[]; active: JobRef[]; completed_last_24h: JobRef[] }

const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };

beforeEach(() => {
  resetRateLimitForTests();
  articles = [];
  vi.mocked(listAudit).mockClear();
});

describe("registration", () => {
  it("registers the nine read tools, viewer-level, with descriptions of at most 2 sentences", async () => {
    const c = await connect(viewer);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["get_job", "get_site", "list_articles", "list_sites", "queue_status", "recent_activity", "site_checks", "site_stats", "topic_coverage"],
    );
    for (const t of tools) {
      const sentences = (t.description ?? "").split(/(?<=\.)\s+/).filter(Boolean);
      expect(sentences.length, t.name).toBeLessThanOrEqual(2);
      expect(t.annotations?.destructiveHint, t.name).toBe(false);
    }
  });
});

describe("list_sites", () => {
  it("filters by status, group and text", async () => {
    const c = await connect(viewer);
    expect((await call<SiteRow[]>(c, "list_sites")).data).toHaveLength(2);
    expect((await call<SiteRow[]>(c, "list_sites", { status: "live" })).data.map((s) => s.site)).toEqual(["wagnotes"]);
    expect((await call<SiteRow[]>(c, "list_sites", { group: "pets-group" })).data[0]?.groups).toEqual(["pets-group"]);
    expect((await call<SiteRow[]>(c, "list_sites", { text: "cook" })).data[0]?.site).toBe("cooknest");
  });
});

describe("get_site", () => {
  it("returns exactly the listed keys and no secrets", async () => {
    const c = await connect(viewer);
    const { data } = await call<Record<string, unknown>>(c, "get_site", { site: "https://www.WagNotes.com/" });
    expect(Object.keys(data).sort()).toEqual(
      ["custom_domain", "domain", "ga4", "groups", "pending_changes", "schedule", "site", "status", "topics", "vertical"].sort(),
    );
    expect(data.topics).toEqual(["Cats", "Dogs", "Puppy Care", "Birds", "Fish"]);
    expect(data.schedule).toEqual({ preferred_days: ["Monday", "Friday"], articles_per_day: 3 });
    expect(data.ga4).toBe("G-TEST123");
    expect(JSON.stringify(data)).not.toContain("shh");
  });
  it("says so for an unknown site", async () => {
    const c = await connect(viewer);
    const r = await call(c, "get_site", { site: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("No site called nope");
  });
});

describe("topic_coverage", () => {
  const pub = "published";
  it("counts like articleBelongsToTopic and flags topics under the minimum", async () => {
    articles = [
      { slug: "a", status: pub, topics: ["Cats"], tags: [] },
      { slug: "b", status: pub, topics: ["cats", "Dogs"], tags: [] },
      { slug: "c", status: pub, topics: ["Cats"], tags: [] },
      { slug: "d", status: pub, tags: ["puppy-care"] }, // legacy tag only
      { slug: "e", status: pub, tags: ["random"] }, // untagged
    ];
    const c = await connect(viewer);
    const { data } = await call<Coverage>(c, "topic_coverage", { site: "wagnotes" });
    expect(data.total).toBe(5);
    expect(data.hidden).toBe(0);
    const by = Object.fromEntries(data.topics.map((t) => [t.topic, t]));
    expect(by["Cats"]).toEqual({ topic: "Cats", count: 3, ok: true });
    expect(by["Dogs"]).toEqual({ topic: "Dogs", count: 1, ok: false });
    expect(by["Puppy Care"]).toEqual({ topic: "Puppy Care", count: 1, ok: false });
    expect(by["Birds"]?.ok).toBe(false);
    expect(data.untagged).toBe(1);
  });

  const mixed = [
    { slug: "p", status: "published", topics: ["Cats"], tags: [] },
    { slug: "r", status: "review", topics: ["Cats"], tags: [] },
    { slug: "d", status: "draft", topics: ["Cats"], tags: [] },
    { slug: "u", status: "review", tags: [] },
  ];
  it("live counts only published; the rest is reported as hidden", async () => {
    articles = mixed;
    const c = await connect(viewer);
    const { data } = await call<Coverage>(c, "topic_coverage", { site: "wagnotes", branch: "live" });
    expect(data.total).toBe(1);
    expect(data.hidden).toBe(3);
    expect(data.topics.find((t) => t.topic === "Cats")?.count).toBe(1);
    expect(data.untagged).toBe(0);
  });
  it("live falls back to the staging records when main has none (production)", async () => {
    mainArticles = [];
    articles = mixed;
    try {
      const c = await connect(viewer);
      const { data } = await call<Coverage>(c, "topic_coverage", { site: "wagnotes" });
      expect(data.total).toBe(1);
      expect(data.hidden).toBe(3);
      expect(data.topics.find((t) => t.topic === "Cats")?.count).toBe(1);
      const list = await call<{ articles: { slug: string }[] }>(c, "list_articles", { site: "wagnotes" });
      expect(list.data.articles.map((a) => a.slug)).toEqual(["p"]);
    } finally {
      mainArticles = null;
    }
  });
  it("live uses main's records when they exist", async () => {
    mainArticles = [{ slug: "m", status: "published", topics: ["Dogs"], tags: [] }];
    articles = mixed;
    try {
      const c = await connect(viewer);
      const { data } = await call<Coverage>(c, "topic_coverage", { site: "wagnotes" });
      expect(data.total).toBe(1);
      expect(data.topics.find((t) => t.topic === "Dogs")?.count).toBe(1);
      expect(data.topics.find((t) => t.topic === "Cats")?.count).toBe(0);
    } finally {
      mainArticles = null;
    }
  });
  it("staging counts published and review, not draft", async () => {
    articles = mixed;
    const c = await connect(viewer);
    const { data } = await call<Coverage>(c, "topic_coverage", { site: "wagnotes", branch: "staging" });
    expect(data.total).toBe(3);
    expect(data.hidden).toBe(1);
    expect(data.topics.find((t) => t.topic === "Cats")?.count).toBe(2);
    expect(data.untagged).toBe(1);
  });
});

describe("list_articles", () => {
  it("groups near-identical titles as repeats but not unrelated ones", async () => {
    articles = [
      { slug: "why-do-cats-sleep", title: "Why Do Cats Sleep So Much?", publishDate: "2026-12-01", status: "published" },
      { slug: "cats-sleep-explained", title: "Why Cats Sleep So Much: Explained", publishDate: "2026-12-02", status: "published" },
      { slug: "best-cat-toys", title: "Best Cat Toys", publishDate: "2026-12-03", status: "published" },
    ];
    const c = await connect(viewer);
    const { data } = await call<Listing>(c, "list_articles", { site: "wagnotes" });
    expect(data.articles.map((a) => a.slug)).toEqual(["best-cat-toys", "cats-sleep-explained", "why-do-cats-sleep"]);
    expect(data.repeats).toHaveLength(1);
    expect([...(data.repeats[0] ?? [])].sort()).toEqual(["cats-sleep-explained", "why-do-cats-sleep"]);
  });
  it("finds repeats across all titles even when limit trims the returned list", async () => {
    articles = [
      { slug: "old-a", title: "Why Do Cats Sleep So Much?", publishDate: "2026-01-01", status: "published" },
      { slug: "old-b", title: "Why Cats Sleep So Much: Explained", publishDate: "2026-01-02", status: "published" },
      { slug: "new", title: "Best Cat Toys", publishDate: "2026-12-03", status: "published" },
    ];
    const c = await connect(viewer);
    const { data } = await call<Listing>(c, "list_articles", { site: "wagnotes", limit: 1 });
    expect(data.articles.map((a) => a.slug)).toEqual(["new"]);
    expect(data.repeats).toHaveLength(1);
  });
  it("findRepeats ignores singletons", () => {
    expect(findRepeats([{ slug: "a", title: "Best Cat Toys" }])).toEqual([]);
  });
});

describe("queue_status", () => {
  it("splits jobs by state and keeps the last 24h of completions", async () => {
    const now = Date.now();
    vi.mocked(loadQueueJobs).mockResolvedValue({
      jobs: [
        { id: "1", type: "generate", status: "waiting", domain: "wagnotes", count: 2, topic: "Cats" },
        { id: "2", type: "generate", status: "active", domain: "cooknest", count: 1 },
        { id: "3", type: "generate", status: "completed", domain: "wagnotes", count: 3, finishedOn: now - 1000 },
        { id: "4", type: "generate", status: "completed", domain: "wagnotes", count: 3, finishedOn: now - 48 * 3600_000 },
        { id: "5", type: "import", status: "waiting", domain: "wagnotes" },
      ],
    });
    const c = await connect(viewer);
    const all = (await call<Queue>(c, "queue_status")).data;
    expect(all.waiting).toEqual([{ jobId: "1", site: "wagnotes", count: 2, topic: "Cats" }]);
    expect(all.active).toEqual([{ jobId: "2", site: "cooknest", count: 1, topic: null }]);
    expect(all.completed_last_24h.map((j) => j.jobId)).toEqual(["3"]);
    const one = (await call<Queue>(c, "queue_status", { site: "wagnotes.com" })).data;
    expect(one.active).toEqual([]);
  });
  it("reports an unavailable queue", async () => {
    vi.mocked(loadQueueJobs).mockResolvedValue({ jobs: [], unavailable: true });
    const c = await connect(viewer);
    expect((await call(c, "queue_status")).isError).toBe(true);
  });
});

describe("get_job", () => {
  it("maps the pipeline answer", async () => {
    vi.mocked(loadJob).mockResolvedValue({ httpStatus: 200, body: { status: "failed", error: "boom", attempts: 1, progress: 0 } });
    const c = await connect(viewer);
    expect((await call(c, "get_job", { job_id: "9" })).data).toEqual({ state: "failed", progress: 0, failedReason: "boom" });
  });
  it("says so for an unknown job", async () => {
    vi.mocked(loadJob).mockResolvedValue({ httpStatus: 404, body: { status: "error" } });
    const c = await connect(viewer);
    expect((await call(c, "get_job", { job_id: "9" })).text).toBe("No job called 9");
  });
  it("reads an MCP job (mcpjob_ ids) from Mongo with the caller's ctx, not from the pipeline", async () => {
    vi.mocked(loadJob).mockClear();
    vi.mocked(getMcpJob).mockResolvedValue({
      job_id: "mcpjob_0123456789abcdef",
      kind: "create_site",
      owner: "friend@gmail.com",
      status: "running",
      current_step: "create",
      steps: [{ name: "create", status: "running" }],
      logs: [],
      created_at: new Date("2026-12-11T10:00:00Z"),
      heartbeat_at: new Date("2026-12-11T10:00:05Z"),
      finished_at: null,
    });
    const c = await connect(viewer);
    const res = await call<{ job_id: string; status: string; current_step: string }>(c, "get_job", {
      job_id: "mcpjob_0123456789abcdef",
    });
    expect(res.data).toMatchObject({ job_id: "mcpjob_0123456789abcdef", status: "running", current_step: "create" });
    expect(getMcpJob).toHaveBeenCalledWith("mcpjob_0123456789abcdef", viewer);
    expect(loadJob).not.toHaveBeenCalled();
  });
  it("passes an MCP job's not-found message through", async () => {
    const { UserError } = await import("../define-tool");
    vi.mocked(getMcpJob).mockRejectedValue(new UserError("No job called mcpjob_ffffffffffffffff"));
    const c = await connect(viewer);
    expect((await call(c, "get_job", { job_id: "mcpjob_ffffffffffffffff" })).text).toBe(
      "No job called mcpjob_ffffffffffffffff",
    );
  });
  it("still sends pipeline ids to the pipeline", async () => {
    vi.mocked(getMcpJob).mockClear();
    vi.mocked(loadJob).mockResolvedValue({ httpStatus: 200, body: { status: "completed", progress: 100, result: { ok: 1 } } });
    const c = await connect(viewer);
    expect((await call(c, "get_job", { job_id: "1234" })).data).toEqual({ state: "completed", progress: 100, result: { ok: 1 } });
    expect(getMcpJob).not.toHaveBeenCalled();
  });
});

describe("recent_activity", () => {
  it("a viewer only ever sees their own rows, even when asking for someone else", async () => {
    const c = await connect(viewer);
    await call(c, "recent_activity", { email: "boss@example.com", limit: 10 });
    expect(listAudit).toHaveBeenCalledWith({ email: "friend@gmail.com", limit: 10 });
  });
  it("an admin can look at anyone, or at everyone", async () => {
    const c = await connect({ email: "lead@atomiclabs.io", role: "admin" });
    await call(c, "recent_activity", { email: "Boss@Example.com" });
    expect(listAudit).toHaveBeenLastCalledWith({ email: "boss@example.com", limit: 50 });
    await call(c, "recent_activity", {});
    expect(listAudit).toHaveBeenLastCalledWith({ limit: 50 });
  });
  it("clamps the limit to 1..500", async () => {
    const c = await connect(viewer);
    await call(c, "recent_activity", { limit: 0 });
    expect(listAudit).toHaveBeenLastCalledWith({ email: "friend@gmail.com", limit: 1 });
    await call(c, "recent_activity", { limit: 9999 });
    expect(listAudit).toHaveBeenLastCalledWith({ email: "friend@gmail.com", limit: 500 });
  });
});

describe("topic list precedence (matches seed-kv)", () => {
  it("prefers a non-empty brief.topics over topics_v2", async () => {
    expect(topicsOf({ brief: { topics: ["Legacy One", "Legacy Two"], topics_v2: [{ name: "V2 Name" }] } })).toEqual([
      "Legacy One",
      "Legacy Two",
    ]);
  });
  it("derives from topics_v2 names only when brief.topics is empty or missing", () => {
    expect(topicsOf({ brief: { topics: [], topics_v2: [{ name: "V2 Name" }] } })).toEqual(["V2 Name"]);
    expect(topicsOf({ brief: { topics_v2: [{ name: "A" }, { name: "B" }] } })).toEqual(["A", "B"]);
    expect(topicsOf(null)).toEqual([]);
  });
});

describe("site_stats", () => {
  const stats = { siteDomain: "wagnotes" };
  beforeEach(() => {
    resetSiteStatsCacheForTests();
    vi.mocked(loadAllSiteStats).mockReset();
    vi.mocked(loadSiteStats).mockReset();
    vi.mocked(loadSiteCosts).mockReset();
    vi.mocked(loadSiteCosts).mockResolvedValue({ costs: 1 });
    vi.mocked(loadAllSiteStats).mockResolvedValue({ sites: [stats], briefs: new Map() } as never);
  });
  afterEach(() => vi.useRealTimers());

  it("loads the all-sites view once within 5 minutes, then again after", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
    const c = await connect(viewer);
    const first = await call<{ cached_at: string }>(c, "site_stats");
    vi.setSystemTime(new Date("2026-12-10T10:04:00Z"));
    const second = await call<{ cached_at: string }>(c, "site_stats");
    expect(loadAllSiteStats).toHaveBeenCalledTimes(1);
    expect(second.data.cached_at).toBe(first.data.cached_at);
    expect(first.data.cached_at).toBe("2026-12-10T10:00:00.000Z");
    vi.setSystemTime(new Date("2026-12-10T10:06:00Z"));
    await call(c, "site_stats");
    expect(loadAllSiteStats).toHaveBeenCalledTimes(2);
  });
  it("never caches the single-site form", async () => {
    vi.mocked(loadSiteStats).mockResolvedValue(stats as never);
    const c = await connect(viewer);
    await call(c, "site_stats", { site: "wagnotes" });
    await call(c, "site_stats", { site: "wagnotes" });
    expect(loadSiteStats).toHaveBeenCalledTimes(2);
  });
  it("turns pipeline failures into plain messages", async () => {
    const c = await connect(viewer);
    vi.mocked(loadSiteStats).mockRejectedValue(new PipelineReadError("HTTP 404 /site-stats/x", 404));
    expect((await call(c, "site_stats", { site: "wagnotes" })).text).toBe("No stats for wagnotes yet");
    vi.mocked(loadSiteStats).mockRejectedValue(new PipelineReadError("boom", 502));
    expect((await call(c, "site_stats", { site: "wagnotes" })).text).toBe("The content pipeline isn't reachable right now");
  });
});
