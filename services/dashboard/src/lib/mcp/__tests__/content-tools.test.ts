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
  ],
};
vi.mock("@/lib/db/dashboard-index", () => ({ getDashboardIndex: async (): Promise<unknown> => index }));

const V2_ABC = { brief: { topics_v2: [{ name: "A" }, { name: "B" }, { name: "C" }] } };
let siteConfig: Record<string, unknown> = V2_ABC;
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: async (): Promise<unknown> => siteConfig,
  listSiteConfigEntries: async (): Promise<unknown> => [],
}));

let articles: Array<Record<string, unknown>> = [];
vi.mock("@/lib/db/articles", () => ({
  getArticlesMeta: async (): Promise<unknown> => articles,
  getArticleMeta: async (_d: string, slug: string): Promise<unknown> =>
    articles.find((a) => a.slug === slug) ?? null,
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

interface FakeJob {
  id: string;
  data: Record<string, unknown>;
  waitUntilFinished: ReturnType<typeof vi.fn>;
}
let queuedJobs: FakeJob[] = [];
let nextId = 1;
const queue = {
  getJobs: vi.fn(async (): Promise<FakeJob[]> => queuedJobs),
  add: vi.fn(async (_name: string, data: Record<string, unknown>): Promise<FakeJob> => {
    const job: FakeJob = { id: String(nextId++), data, waitUntilFinished: vi.fn() };
    return job;
  }),
};
let redisUp = true;
vi.mock("@/lib/queue", () => ({
  getGenerateQueue: (): unknown => queue,
  isRedisReachable: async (): Promise<boolean> => redisUp,
}));
vi.mock("@/lib/infra-env", () => ({ redisUrl: (): string => "redis://test" }));

let gridSite = false;
vi.mock("@/lib/grid-guard", async () => {
  const { NextResponse } = await import("next/server");
  return {
    gridGenerationGuard: async (): Promise<unknown> =>
      gridSite ? NextResponse.json({ error: "Grid sites don't generate their own articles" }, { status: 409 }) : null,
  };
});

vi.mock("@/lib/site-actions", () => ({ deleteArticleFromStagingCore: vi.fn(async () => undefined) }));

import { deleteArticleFromStagingCore } from "@/lib/site-actions";
import { CONTENT_TOOLS, resetDedicatedSpacingForTests } from "../tools/content";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import type { McpCtx } from "../define-tool";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const otherEditor: McpCtx = { email: "lead@atomiclabs.io", role: "editor" };

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of CONTENT_TOOLS) t.register(server, ctx);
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

function articlesFor(counts: Record<string, number>, total: number): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const [topic, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i++) out.push({ slug: `${topic}-${i}`, status: "published", topics: [topic], tags: [] });
  }
  while (out.length < total) out.push({ slug: `x-${out.length}`, status: "published", tags: [] });
  return out;
}

beforeEach(() => {
  resetRateLimitForTests();
  resetDedicatedSpacingForTests();
  resetMcpIndexesForTests();
  fake.cols.clear();
  articles = [];
  queuedJobs = [];
  nextId = 1;
  redisUp = true;
  gridSite = false;
  siteConfig = V2_ABC;
  queue.add.mockClear();
  queue.getJobs.mockClear();
  vi.mocked(deleteArticleFromStagingCore).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("registration", () => {
  it("registers the four content tools with short descriptions; only delete_article is destructive", async () => {
    const c = await connect(editor);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["delete_article", "fill_topics", "generate_articles", "generate_dedicated_article"],
    );
    for (const t of tools) {
      const sentences = (t.description ?? "").split(/(?<=\.)\s+/).filter(Boolean);
      expect(sentences.length, t.name).toBeLessThanOrEqual(2);
      expect(t.annotations?.destructiveHint, t.name).toBe(t.name === "delete_article");
    }
    const del = tools.find((t) => t.name === "delete_article");
    expect(del?.description?.toLowerCase()).toContain("confirm");
  });

  it("refuses viewers", async () => {
    const c = await connect({ email: "friend@gmail.com", role: "viewer" });
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Your access is view-only");
  });
});

describe("generate_articles", () => {
  it("does not enqueue while a job for the site is waiting", async () => {
    queuedJobs = [
      { id: "77", data: { siteDomain: "wagnotes", count: 3 }, waitUntilFinished: vi.fn() },
      { id: "78", data: { siteDomain: "cooknest", count: 3 }, waitUntilFinished: vi.fn() },
    ];
    const c = await connect(editor);
    const { data } = await call<{ queued: boolean; reason: string; jobs: Array<{ job_id: string }> }>(
      c,
      "generate_articles",
      { site: "wagnotes.com", count: 2 },
    );
    expect(data.queued).toBe(false);
    expect(data.reason).toBe("A job for wagnotes is already waiting/active");
    expect(data.jobs.map((j) => j.job_id)).toEqual(["77"]);
    expect(queue.add).not.toHaveBeenCalled();
    expect(queue.getJobs).toHaveBeenCalledWith(["waiting", "active", "delayed"]);
  });

  it("enqueues with the dashboard's job data when allow_duplicate is true, without waiting", async () => {
    queuedJobs = [{ id: "77", data: { siteDomain: "wagnotes" }, waitUntilFinished: vi.fn() }];
    const c = await connect(editor);
    const { data } = await call<{ queued: boolean; job_id: string }>(c, "generate_articles", {
      site: "wagnotes",
      count: 4,
      topic: "b",
      allow_duplicate: true,
    });
    expect(data).toEqual({ queued: true, job_id: "1" });
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith("generate", {
      siteDomain: "wagnotes",
      count: 4,
      branch: "staging/wagnotes",
      triggeredBy: "manual",
      requestedBy: "mcp:staff@atomiclabs.io",
      bypassSchedule: true,
      topicName: "B",
    });
    const job = (await queue.add.mock.results[0]!.value) as FakeJob;
    expect(job.waitUntilFinished).not.toHaveBeenCalled();
  });

  it("says the queue is down when Redis doesn't answer", async () => {
    redisUp = false;
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("The generation queue is down, try again later");
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("refuses a Grid site with the guard's message", async () => {
    gridSite = true;
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Grid sites don't generate their own articles");
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("refuses a topic that isn't one of the site's per-topic sources, listing them", async () => {
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1, topic: "Zebras" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("wagnotes has no topic called Zebras. Its topics: A, B, C");
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("on a legacy site refuses a topic but allows a plain run", async () => {
    siteConfig = { brief: { topics: ["A", "B"] } };
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1, topic: "A" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "This site has no per-topic sources, so a topic can't be targeted. Leave topic out, or use generate_dedicated_article.",
    );
    expect(queue.add).not.toHaveBeenCalled();
    const ok = await call(c, "generate_articles", { site: "wagnotes", count: 2 });
    expect(ok.data).toEqual({ queued: true, job_id: "1" });
    expect(queue.add.mock.calls[0]![1]).not.toHaveProperty("topicName");
  });

  it("rejects a count above 20", async () => {
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 21 });
    expect(r.isError).toBe(true);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

const QUEUE_UNREACHABLE =
  "The generation queue isn't reachable from here. In local dev the dashboard's Redis isn't the pipeline's; try again in production or set REDIS_URL=redis://localhost:6379.";

function openJob(id: string, count: number): FakeJob {
  return { id, data: { siteDomain: "wagnotes", count }, waitUntilFinished: vi.fn() };
}

describe("queue errors (grid dev's Redis refuses BullMQ)", () => {
  it("generate_articles: a getJobs NOPERM error becomes a plain message and is logged", async () => {
    const real = new Error("NOPERM this user has no permissions to run the 'info' command");
    queue.getJobs.mockRejectedValueOnce(real);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(QUEUE_UNREACHABLE);
    expect(r.text).not.toContain("NOPERM");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("getJobs"), real);
    expect(queue.add).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("generate_articles: an add error becomes the same message", async () => {
    queue.add.mockRejectedValueOnce(new Error("NOPERM add"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(QUEUE_UNREACHABLE);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("add"), expect.any(Error));
    err.mockRestore();
  });

  it("fill_topics: a getJobs error becomes the same message", async () => {
    articles = articlesFor({ A: 5, B: 1, C: 0 }, 28);
    queue.getJobs.mockRejectedValueOnce(new Error("NOPERM"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const c = await connect(editor);
    const r = await call(c, "fill_topics", { site: "wagnotes" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(QUEUE_UNREACHABLE);
    expect(queue.add).not.toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("spending cap (regardless of allow_duplicate)", () => {
  it("generate_articles refuses at 2 open jobs even with allow_duplicate", async () => {
    queuedJobs = [openJob("1", 2), openJob("2", 2)];
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1, allow_duplicate: true });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "wagnotes already has 2 generation jobs waiting or running (the limit is 2). Wait for them to finish.",
    );
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("generate_articles refuses at 2 open jobs without allow_duplicate too", async () => {
    queuedJobs = [openJob("1", 2), openJob("2", 2)];
    const c = await connect(editor);
    const r = await call(c, "generate_articles", { site: "wagnotes", count: 1 });
    expect(r.isError).toBe(true);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("generate_articles refuses past 40 queued articles, allows exactly 40", async () => {
    queuedJobs = [openJob("1", 30)];
    const c = await connect(editor);
    const over = await call(c, "generate_articles", { site: "wagnotes", count: 11, allow_duplicate: true });
    expect(over.isError).toBe(true);
    expect(over.text).toBe(
      "That would put 41 articles in the queue for wagnotes (30 already queued); the limit is 40 at a time.",
    );
    expect(queue.add).not.toHaveBeenCalled();
    const ok = await call(c, "generate_articles", { site: "wagnotes", count: 10, allow_duplicate: true });
    expect(ok.data).toEqual({ queued: true, job_id: "1" });
  });

  it("other sites' jobs don't count", async () => {
    queuedJobs = [
      { id: "1", data: { siteDomain: "cooknest", count: 20 }, waitUntilFinished: vi.fn() },
      { id: "2", data: { siteDomain: "cooknest", count: 20 }, waitUntilFinished: vi.fn() },
    ];
    const c = await connect(editor);
    const ok = await call(c, "generate_articles", { site: "wagnotes", count: 20 });
    expect(ok.data).toEqual({ queued: true, job_id: "1" });
  });

  it("fill_topics refuses at 2 open jobs", async () => {
    articles = articlesFor({ A: 5, B: 1, C: 0 }, 28);
    queuedJobs = [openJob("1", 1), openJob("2", 1)];
    const c = await connect(editor);
    const r = await call(c, "fill_topics", { site: "wagnotes" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("the limit is 2");
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("fill_topics refuses a plan over 40 articles and queues nothing", async () => {
    const names = Array.from({ length: 10 }, (_, i) => `T${i}`);
    siteConfig = { brief: { topics_v2: names.map((name) => ({ name })) } };
    articles = [];
    const c = await connect(editor);
    const r = await call(c, "fill_topics", { site: "wagnotes", min_per_topic: 5, target_total: 100, max_total: 100 });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      "That would put 50 articles in the queue for wagnotes (0 already queued); the limit is 40 at a time.",
    );
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe("generate_dedicated_article", () => {
  it("sends the 2026-12-08 prompt and returns the slug", async () => {
    const fetchMock = vi.fn(async (): Promise<Response> =>
      new Response(JSON.stringify({ status: "created", slug: "why-b-matters", articleStatus: "published" }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const c = await connect(editor);
    const { data } = await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "b", subject: "Why B matters" });
    expect(data).toMatchObject({ created: true, slug: "why-b-matters" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://pipeline.test/content-generate-dedicated");
    expect(JSON.parse(init.body as string)).toEqual({
      siteDomain: "wagnotes",
      branch: "staging/wagnotes",
      userPrompt: "For the B section: Why B matters. Tag it B.",
    });
  });

  it("refuses a second call for the same site within 45 s", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => new Response(JSON.stringify({ status: "created", slug: "s1" }), { status: 201 })),
    );
    const c = await connect(editor);
    expect((await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "One" })).isError).toBe(false);
    const r = await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "Two" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Wait \d+s before the next article for wagnotes$/);
  });

  it("allows the next call once 45 s have passed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => new Response(JSON.stringify({ status: "created", slug: "s1" }), { status: 201 })),
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const c = await connect(editor);
    expect((await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "One" })).isError).toBe(false);
    now.mockReturnValue(1_000_000 + 44_000);
    const early = await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "Two" });
    expect(early.text).toBe("Wait 1s before the next article for wagnotes");
    now.mockReturnValue(1_000_000 + 45_000);
    const later = await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "Two" });
    expect(later.isError).toBe(false);
    expect(later.data).toMatchObject({ created: true });
    now.mockRestore();
  });

  it("doesn't pass the pipeline's error text to the client", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> =>
        new Response(JSON.stringify({ status: "error", message: "Could not read site brief: GitHub 401 token xyz" }), { status: 500 }),
      ),
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const c = await connect(editor);
    const r = await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "One" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("The article writer returned an error. It was logged.");
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("returns pending when the pipeline takes longer than the fetch timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit): Promise<Response> =>
          new Promise((_, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      ),
    );
    const c = await connect(editor);
    const pending = call(c, "generate_dedicated_article", { site: "wagnotes", topic: "A", subject: "Slow one" });
    await vi.advanceTimersByTimeAsync(35_001);
    const { data } = await pending;
    expect(data).toEqual({ created: "pending", note: "Still writing; check list_articles in a few minutes" });
  });

  it("refuses a topic the site doesn't have", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const c = await connect(editor);
    const r = await call(c, "generate_dedicated_article", { site: "wagnotes", topic: "Zebras", subject: "Stripes" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Zebras");
  });
});

describe("fill_topics", () => {
  it("enqueues the gap per short topic: B x2 and C x3 at total 28 / max 35", async () => {
    articles = articlesFor({ A: 5, B: 1, C: 0 }, 28);
    const c = await connect(editor);
    const { data } = await call<{
      before: { total: number };
      enqueued: Array<{ topic: string; count: number; job_id: string }>;
      still_short_after_jobs_estimate: unknown;
    }>(c, "fill_topics", { site: "wagnotes" });
    expect(data.before.total).toBe(28);
    const byTopic = Object.fromEntries(data.enqueued.map((e) => [e.topic, e.count]));
    expect(byTopic).toEqual({ B: 2, C: 3 });
    expect(queue.add).toHaveBeenCalledTimes(2);
    for (const [, jobData] of queue.add.mock.calls) {
      expect(jobData).toMatchObject({
        siteDomain: "wagnotes",
        branch: "staging/wagnotes",
        triggeredBy: "manual",
        requestedBy: "mcp:staff@atomiclabs.io",
        bypassSchedule: true,
      });
    }
  });

  it("never pushes the total over max_total: at total 34 it enqueues at most 1", async () => {
    articles = articlesFor({ A: 5, B: 1, C: 0 }, 34);
    const c = await connect(editor);
    const { data } = await call<{ enqueued: Array<{ count: number }> }>(c, "fill_topics", { site: "wagnotes" });
    const sum = data.enqueued.reduce((n, e) => n + e.count, 0);
    expect(sum).toBeLessThanOrEqual(1);
    expect(sum).toBe(1);
  });

  it("maps menu topics to per-topic sources by case and by slug; unmapped ones need dedicated articles", async () => {
    siteConfig = {
      brief: {
        topics: ["cats", "Puppy Care", "Birds"],
        topics_v2: [{ name: "Cats" }, { name: "puppy-care" }, { name: "Fish" }],
      },
    };
    articles = [];
    const c = await connect(editor);
    const { data } = await call<{
      enqueued: Array<{ topic: string; count: number }>;
      needs_dedicated: string[];
      note?: string;
    }>(c, "fill_topics", { site: "wagnotes" });
    expect(data.enqueued.map((e) => [e.topic, e.count])).toEqual([
      ["cats", 3],
      ["Puppy Care", 3],
    ]);
    expect(queue.add.mock.calls.map(([, d]) => (d as { topicName?: string }).topicName)).toEqual(["Cats", "puppy-care"]);
    expect(data.needs_dedicated).toEqual(["Birds"]);
    expect(data.note).toBe("Use generate_dedicated_article for these");
  });

  it("on a legacy site (no per-topic sources) enqueues nothing", async () => {
    siteConfig = { brief: { topics: ["A", "B"] } };
    articles = [];
    const c = await connect(editor);
    const { data } = await call<{ enqueued: unknown[]; note: string }>(c, "fill_topics", { site: "wagnotes" });
    expect(data.enqueued).toEqual([]);
    expect(data.note).toBe("This site has no per-topic sources; use generate_dedicated_article to fill topics.");
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("does not enqueue while a job for the site is waiting or active", async () => {
    articles = articlesFor({ A: 5, B: 1, C: 0 }, 28);
    queuedJobs = [{ id: "9", data: { siteDomain: "wagnotes" }, waitUntilFinished: vi.fn() }];
    const c = await connect(editor);
    const { data } = await call<{ enqueued: unknown[] }>(c, "fill_topics", { site: "wagnotes" });
    expect(data.enqueued).toEqual([]);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe("delete_article", () => {
  beforeEach(() => {
    articles = [{ slug: "old-post", title: "Old Post", status: "published", topics: ["A"] }];
  });

  async function dryRun(c: Client, slug = "old-post"): Promise<string> {
    const { data } = await call<{ dry_run: boolean; confirm_token: string }>(c, "delete_article", { site: "wagnotes", slug });
    return data.confirm_token;
  }

  it("without a token does a dry run and deletes nothing", async () => {
    const c = await connect(editor);
    const { data } = await call(c, "delete_article", { site: "wagnotes.com", slug: "old-post" });
    expect(data).toMatchObject({
      dry_run: true,
      will_delete: { site: "wagnotes", slug: "old-post", title: "Old Post" },
      effect: "Removed from staging now; removed from the live site at the next Apply to Live",
    });
    expect(String(data.confirm_token)).toMatch(/^atl_cf_/);
    expect(deleteArticleFromStagingCore).not.toHaveBeenCalled();
  });

  it("with the token and the same input deletes once; the same token again is refused", async () => {
    const c = await connect(editor);
    const token = await dryRun(c);
    const ok = await call(c, "delete_article", { site: "https://www.WagNotes.com/", slug: "old-post", confirm_token: token });
    expect(ok.data).toEqual({ deleted: true });
    expect(deleteArticleFromStagingCore).toHaveBeenCalledTimes(1);
    expect(deleteArticleFromStagingCore).toHaveBeenCalledWith("wagnotes", "old-post");

    const again = await call(c, "delete_article", { site: "wagnotes", slug: "old-post", confirm_token: token });
    expect(again.isError).toBe(true);
    expect(again.text).toBe("That confirmation expired or doesn't match. Ask again.");
    expect(deleteArticleFromStagingCore).toHaveBeenCalledTimes(1);
  });

  it("refuses the token with a different slug", async () => {
    articles.push({ slug: "other-post", title: "Other", status: "published" });
    const c = await connect(editor);
    const token = await dryRun(c);
    const r = await call(c, "delete_article", { site: "wagnotes", slug: "other-post", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("That confirmation expired or doesn't match. Ask again.");
    expect(deleteArticleFromStagingCore).not.toHaveBeenCalled();
  });

  it("refuses the token when another person uses it", async () => {
    const token = await dryRun(await connect(editor));
    const r = await call(await connect(otherEditor), "delete_article", { site: "wagnotes", slug: "old-post", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(deleteArticleFromStagingCore).not.toHaveBeenCalled();
  });

  it("refuses a confirmed delete when the article has gone since the dry run", async () => {
    const c = await connect(editor);
    const token = await dryRun(c);
    articles = [];
    const r = await call(c, "delete_article", { site: "wagnotes", slug: "old-post", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("No article old-post on wagnotes");
    expect(deleteArticleFromStagingCore).not.toHaveBeenCalled();
  });

  it("says so for an article that isn't there", async () => {
    const c = await connect(editor);
    const r = await call(c, "delete_article", { site: "wagnotes", slug: "nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("No article nope on wagnotes");
  });
});
