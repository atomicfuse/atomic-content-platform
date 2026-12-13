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

interface IndexEntry {
  domain: string;
  status: string;
  staging_branch: string | null;
  preview_url: string | null;
  custom_domain: string | null;
}
let index: { sites: IndexEntry[]; deleted?: IndexEntry[] } = { sites: [] };
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(async (): Promise<unknown> => structuredClone(index)),
}));

vi.mock("@/lib/reference-data", () => ({
  getVerticals: vi.fn(async () => [{ id: "v-pets", name: "Pets", iab_code: "IAB16" }]),
  getAllCategories: vi.fn(async () => []),
  getTopTags: vi.fn(async () => []),
}));
vi.mock("@/lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github")>()),
  listNetworkDirectory: vi.fn(async () => [
    { type: "file", name: "pets.yaml" },
    { type: "file", name: "ready.yaml" },
    { type: "file", name: "taboola.yaml" },
  ]),
}));

vi.mock("@/lib/site-create", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/site-create")>();
  return { ...actual, createSiteCore: vi.fn() };
});
vi.mock("@/lib/site-domain", () => ({
  getAvailableZonesCore: vi.fn(async () => [
    { domain: "wagnotes.com", zoneId: "zone-wag" },
    { domain: "cooknest.com", zoneId: "zone-cook" },
  ]),
  attachCustomDomainCore: vi.fn(),
  goLiveCore: vi.fn(),
}));
vi.mock("@/lib/publish-staging", () => ({ publishStagingToProductionCore: vi.fn(async () => undefined) }));
vi.mock("@/lib/live-verify", () => ({ verifyLiveSite: vi.fn() }));
vi.mock("@/lib/site-config-save", () => ({ saveSiteConfigCore: vi.fn() }));

let siteConfig: Record<string, unknown> | null = {};
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: async (): Promise<unknown> => siteConfig,
  listSiteConfigEntries: async (): Promise<unknown> => [],
}));
vi.mock("@/lib/db/configs", () => ({
  getOrgConfig: async (): Promise<unknown> => null,
  getGroupConfig: async (): Promise<unknown> => null,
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
vi.mock("@/lib/site-actions", () => ({ deleteArticleFromStagingCore: vi.fn() }));
vi.mock("@/lib/grid-guard", () => ({ gridGenerationGuard: async (): Promise<null> => null }));

interface FakeQueueJob {
  id: string;
  data: Record<string, unknown>;
}
let openQueueJobs: FakeQueueJob[] = [];
let nextQueueId = 1;
/** When set, jobs added to the queue stay open (waiting) until a test clears openQueueJobs. */
let addedJobsStayOpen = false;
const queue = {
  getJobs: vi.fn(async (): Promise<FakeQueueJob[]> => openQueueJobs),
  add: vi.fn(async (_name: string, data: Record<string, unknown>): Promise<FakeQueueJob> => {
    const job = { id: String(nextQueueId++), data };
    if (addedJobsStayOpen) openQueueJobs = [...openQueueJobs, job];
    return job;
  }),
};
vi.mock("@/lib/queue", () => ({
  getGenerateQueue: (): unknown => queue,
  isRedisReachable: async (): Promise<boolean> => true,
}));
vi.mock("@/lib/infra-env", () => ({ redisUrl: (): string => "redis://test" }));

vi.mock("../tools/read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/read")>();
  return { ...actual, computeTopicCoverage: vi.fn(), loadArticles: vi.fn(async () => []) };
});

import { createSiteCore } from "@/lib/site-create";
import { attachCustomDomainCore, goLiveCore } from "@/lib/site-domain";
import type { ExtraHostnamesReport } from "@/lib/extra-hostnames";

/** What attachCustomDomainCore reports for www. and en. */
const EXTRAS: ExtraHostnamesReport = {
  www: { hostname: "www.wagnotes.com", state: "already_there", detail: "www.wagnotes.com is already on atl-sites-workers-manager." },
  en: { hostname: "en.wagnotes.com", state: "added", project: "cf-static-mkt-2", detail: "Added en.wagnotes.com to cf-static-mkt-2 (23 of 100)." },
  warnings: [],
};
import { publishStagingToProductionCore } from "@/lib/publish-staging";
import { verifyLiveSite } from "@/lib/live-verify";
import { saveSiteConfigCore, type SaveSiteInput } from "@/lib/site-config-save";
import { computeTopicCoverage, type TopicCoverage } from "../tools/read";
import { LAUNCH_TOOLS, ARTICLES_POLL_MS, ARTICLES_WAIT_MS, FILL_BUSY_WAIT_MS } from "../tools/launch";
import { CREATE_TOOLS } from "../tools/create";
import type { ToolRegistrar } from "../define-tool";
import { getMcpJob, resumeJob, type McpJobView } from "../jobs";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import type { McpCtx } from "../define-tool";
import type { WizardFormData } from "@/types/dashboard";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const otherEditor: McpCtx = { email: "lead@atomiclabs.io", role: "editor" };
const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };
const admin: McpCtx = { email: "boss@example.com", role: "admin" };

const createMock = vi.mocked(createSiteCore);
const attachMock = vi.mocked(attachCustomDomainCore);
const goLiveMock = vi.mocked(goLiveCore);
const publishMock = vi.mocked(publishStagingToProductionCore);
const verifyMock = vi.mocked(verifyLiveSite);
const saveMock = vi.mocked(saveSiteConfigCore);
const coverageMock = vi.mocked(computeTopicCoverage);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

const TOPIC_NAMES = ["Topic 1", "Topic 2", "Topic 3", "Topic 4", "Topic 5"];
/** What computeTopicCoverage returns now (per topic counts). */
let counts: Record<string, number> = {};

function coverageOf(c: Record<string, number>): TopicCoverage {
  const topics = Object.entries(c).map(([topic, count]) => ({ topic, count, ok: count >= 3 }));
  return { total: topics.reduce((n, t) => n + t.count, 0), topics, untagged: 0, hidden: 0 };
}

function fullCounts(n = 7): Record<string, number> {
  return Object.fromEntries(TOPIC_NAMES.map((t) => [t, n]));
}

function topics(): Array<{ name: string; filter: { category_ids: string[]; tag_ids: string[] } }> {
  return TOPIC_NAMES.map((name, i) => ({ name, filter: { category_ids: [`c${i}`], tag_ids: [`t${i}`] } }));
}

function args(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: "wagnotes",
    site_name: "Wag Notes",
    vertical: "Pets",
    topics: topics(),
    groups: ["pets"],
    ga4: "G-ABC123XYZ9",
    custom_domain: "wagnotes.com",
    ...overrides,
  };
}

async function connect(ctx: McpCtx, tools: readonly ToolRegistrar[] = LAUNCH_TOOLS): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of tools) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  a: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: T; text: string }> {
  const res = (await client.callTool({ name, arguments: a })) as CallToolResult;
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

function job(id: string, ctx: McpCtx = editor): Promise<McpJobView> {
  return getMcpJob(id, ctx);
}

async function waitFor(id: string, status: string, step?: string): Promise<McpJobView> {
  await vi.waitFor(async () => {
    const v = await job(id);
    expect(v.status, JSON.stringify(v.steps)).toBe(status);
    if (step !== undefined) expect(v.current_step).toBe(step);
  });
  return job(id);
}

async function launch(client: Client, a: Record<string, unknown> = args()): Promise<string> {
  const r = await call<{ job_id: string }>(client, "launch_site", a);
  expect(r.isError, r.text).toBe(false);
  return r.data.job_id;
}

/** Resume a waiting job with a fresh confirm token from get_job. */
async function confirm(client: Client, id: string): Promise<void> {
  const token = (await job(id)).confirm_token;
  expect(token).toBeTruthy();
  const r = await call(client, "resume_job", { job_id: id, confirm_token: token });
  expect(r.isError, r.text).toBe(false);
}

function stepStatus(view: McpJobView, name: string): string | undefined {
  return view.steps.find((s) => s.name === name)?.status;
}

function jobCount(): number {
  return fake.cols.get("mcp_jobs")?.docs.length ?? 0;
}

function lockRows(): unknown[] {
  return (fake.cols.get("mcp_locks")?.docs ?? []).map((d) => d._id);
}

const CONFIG_UNREADABLE = "Couldn't read wagnotes's config right now; resume this job with resume_job in a minute.";
const STALE_TOKEN =
  "That confirm_token isn't valid for this job (only its owner can confirm; tokens are single use and last 10 minutes). Call get_job for a fresh one.";

type SeedStep = { name: string; status: string; output?: unknown };

/** The steps of a launch that got as far as the go-live confirmation (done), plus `extra`. */
function stepsThroughConfirm(extra: Array<[string, string]>): SeedStep[] {
  const done = (name: string, output?: unknown): SeedStep => ({ name, status: "done", ...(output !== undefined ? { output } : {}) });
  return [
    done("create", { staging_url: "https://preview.test/?_atl_site=wagnotes" }),
    done("wait_preview"),
    done("fill", { enqueued: [] }),
    done("wait_articles"),
    done("coverage", { total: 35, topics: [], needs_dedicated: [] }),
    { name: "coverage_gate", status: "skipped" },
    { name: "coverage_recheck", status: "skipped" },
    done("settings", {}),
    done("confirm_go_live"),
    ...extra.map(([name, status]) => ({ name, status })),
  ];
}

/** A launch_site job doc for wagnotes / wagnotes.com. `stale`: its heartbeat is 5 min old (interrupted). */
function seedLaunchJob(id: string, steps: SeedStep[], opts: { status?: string; stale?: boolean } = {}): void {
  const at = new Date(Date.now() - (opts.stale === false ? 0 : 5 * 60_000));
  fake.db.collection("mcp_jobs").docs.push({
    _id: id,
    owner: editor.email,
    owner_role: editor.role,
    kind: "launch_site",
    input: {
      ...args(),
      vertical_id: "v-pets",
      domain: "wagnotes.com",
      preferred_days: ["Tuesday", "Thursday"],
      zone_id: "zone-wag",
    },
    status: opts.status ?? "running",
    steps: steps.map((st) => ({ ...st, at })),
    logs: [],
    run_id: "deadrun",
    created_at: at,
    heartbeat_at: at,
    finished_at: null,
  });
}

function indexSite(status: string, custom_domain: string | null = null): void {
  index.sites.push({
    domain: "wagnotes",
    status,
    staging_branch: "staging/wagnotes",
    preview_url: "https://preview.test/?_atl_site=wagnotes",
    custom_domain,
  });
}

beforeEach(() => {
  resetRateLimitForTests();
  resetMcpIndexesForTests();
  fake.cols.clear();
  index = { sites: [] };
  counts = fullCounts();
  openQueueJobs = [];
  nextQueueId = 1;
  addedJobsStayOpen = false;
  siteConfig = { groups: ["pets"], brief: { topics_v2: TOPIC_NAMES.map((name) => ({ name })) } };

  createMock.mockReset();
  createMock.mockImplementation(async (form: WizardFormData) => {
    const slug = form.pagesProjectName;
    index.sites.push({
      domain: slug,
      status: "Staging",
      staging_branch: `staging/${slug}`,
      preview_url: `https://preview.test/?_atl_site=${slug}`,
      custom_domain: null,
    });
    return { stagingUrl: `https://preview.test/?_atl_site=${slug}`, siteFolder: slug };
  });
  goLiveMock.mockReset();
  goLiveMock.mockImplementation(async (site: string) => {
    const e = index.sites.find((s) => s.domain === site)!;
    e.status = e.custom_domain ? "Live" : "Ready";
    return { status: e.status as "Ready" | "Live" };
  });
  attachMock.mockReset();
  attachMock.mockImplementation(async (site: string, domain: string) => {
    const e = index.sites.find((s) => s.domain === site)!;
    e.custom_domain = domain;
    e.status = "Live";
    return { success: true, extras: EXTRAS };
  });
  publishMock.mockClear();
  verifyMock.mockReset();
  verifyMock.mockResolvedValue({ checks: [], all_ok: true, hostnames: [] });
  saveMock.mockReset();
  saveMock.mockImplementation(async (input: SaveSiteInput) => {
    const u = (input.configUpdates ?? {}) as Record<string, unknown>;
    if (u.groups) siteConfig = { ...siteConfig, groups: u.groups };
    if (u.tracking) siteConfig = { ...siteConfig, tracking: u.tracking };
    return { status: "ok" };
  });
  coverageMock.mockReset();
  coverageMock.mockImplementation(async () => coverageOf(counts));
  queue.add.mockClear();
  queue.getJobs.mockClear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("registration and roles", () => {
  it("registers launch_site, resume_job and cancel_job (destructive) and list_my_jobs", async () => {
    const c = await connect(editor);
    const { tools } = await c.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual(["cancel_job", "launch_site", "list_my_jobs", "resume_job"]);
    expect(byName.get("launch_site")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("resume_job")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("cancel_job")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("list_my_jobs")?.annotations?.destructiveHint).toBe(false);
    for (const t of tools) {
      const sentences = (t.description ?? "").split(/(?<=\.)\s+/).filter(Boolean);
      expect(sentences.length, t.name).toBeLessThanOrEqual(2);
    }
  });

  it("a viewer can't call launch_site, resume_job or cancel_job", async () => {
    const c = await connect(viewer);
    const l = await call(c, "launch_site", args());
    expect(l.isError).toBe(true);
    expect(l.text).toBe("Your access is view-only");
    const r = await call(c, "resume_job", { job_id: "mcpjob_0000000000000000" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Your access is view-only");
    const x = await call(c, "cancel_job", { job_id: "mcpjob_0000000000000000" });
    expect(x.isError).toBe(true);
    expect(x.text).toBe("Your access is view-only");
    expect(jobCount()).toBe(0);
  });

  it("launch_site allows 3 calls a minute per person", async () => {
    const c = await connect(editor);
    for (let i = 0; i < 3; i++) {
      const r = await call(c, "launch_site", args({ ga4: "bad" }));
      expect(r.text).not.toBe("Too many requests, try again in a minute");
    }
    const fourth = await call(c, "launch_site", args({ ga4: "bad" }));
    expect(fourth.text).toBe("Too many requests, try again in a minute");
  });
});

describe("launch_site call-time checks (nothing starts)", () => {
  it("refuses a bad GA4 id", async () => {
    const c = await connect(editor);
    const r = await call(c, "launch_site", args({ ga4: "UA-12345" }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe("ga4 must look like G-ABC123XYZ9 (G- then 6 to 12 capitals or digits)");
    expect(jobCount()).toBe(0);
  });

  it("refuses header sizes out of range", async () => {
    const c = await connect(editor);
    const a = await call(c, "launch_site", args({ header: { logo_height: 63 } }));
    expect(a.text).toBe("logo_height must be an even whole number from 32 to 96 (got 63)");
    resetRateLimitForTests();
    const b = await call(c, "launch_site", args({ header: { logo_height_footer: 22 } }));
    expect(b.text).toBe("logo_height_footer must be an even whole number from 24 to 96 (got 22)");
    resetRateLimitForTests();
    const d = await call(c, "launch_site", args({ header: { menu_item_font_size: 25 } }));
    expect(d.text).toBe("menu_item_font_size must be a whole number from 10 to 24 (got 25)");
    expect(jobCount()).toBe(0);
  });

  it("applies create_site's checks: topics, slug, existing site", async () => {
    const c = await connect(editor);
    const three = await call(c, "launch_site", args({ topics: topics().slice(0, 3) }));
    expect(three.text).toBe("A site needs 4–5 menu topics; you gave 3.");
    resetRateLimitForTests();
    index.sites.push({ domain: "wagnotes", status: "Live", staging_branch: null, preview_url: null, custom_domain: null });
    const taken = await call(c, "launch_site", args());
    expect(taken.text).toBe('A site called "wagnotes" already exists; choose a different slug.');
    expect(jobCount()).toBe(0);
  });

  it("refuses a domain that isn't an available Cloudflare zone", async () => {
    const c = await connect(editor);
    const r = await call(c, "launch_site", args({ custom_domain: "nope.com" }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe("nope.com isn't an available Cloudflare zone. Add it to Cloudflare first.");
    expect(jobCount()).toBe(0);
  });

  it("refuses a domain already attached to another site", async () => {
    index.sites.push({
      domain: "cooknest",
      status: "Live",
      staging_branch: "staging/cooknest",
      preview_url: null,
      custom_domain: "wagnotes.com",
    });
    const c = await connect(editor);
    const r = await call(c, "launch_site", args({ custom_domain: "https://www.WagNotes.com/" }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe("wagnotes.com is already attached to cooknest. Detach it from cooknest in the dashboard first.");
    expect(jobCount()).toBe(0);
  });

  it("refuses a second launch of the same slug or the same domain while the first is open", async () => {
    const c = await connect(editor);
    const first = await launch(c);
    await waitFor(first, "waiting_confirm", "confirm_go_live");
    const sameSlug = await call(c, "launch_site", args({ custom_domain: "cooknest.com" }));
    // The site now exists in the index.
    expect(sameSlug.text).toBe('A site called "wagnotes" already exists; choose a different slug.');
    resetRateLimitForTests();
    const sameDomain = await call(c, "launch_site", args({ slug: "wagnotes-two" }));
    expect(sameDomain.isError).toBe(true);
    expect(sameDomain.text).toBe(
      `wagnotes.com is already being launched by staff@atomiclabs.io (job ${first}, waiting for confirmation). Check it with get_job, or cancel it with cancel_job.`,
    );
    // Another editor can't see the job, so they are told who owns it and how it can be cancelled.
    const other = await connect(otherEditor);
    const theirs = await call(other, "launch_site", args({ slug: "wagnotes-three" }));
    expect(theirs.text).toBe(
      `wagnotes.com is already being launched by staff@atomiclabs.io (job ${first}, waiting for confirmation). They or an admin can cancel it with cancel_job.`,
    );
  });
});

describe("launch_site job", () => {
  it("happy path: stops at confirm_go_live with a summary, then go_live → attach → verify after resume_job", async () => {
    const c = await connect(editor);
    const id = await launch(c);
    const waiting = await waitFor(id, "waiting_confirm", "confirm_go_live");

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(goLiveMock).not.toHaveBeenCalled();
    expect(attachMock).not.toHaveBeenCalled();
    // No lock (site-create, publish:<site>) and no slug claim is held while it waits.
    expect(lockRows()).toEqual([]);
    expect(waiting.steps.map((s) => [s.name, s.status])).toEqual([
      ["create", "done"],
      ["wait_preview", "done"],
      ["fill", "done"],
      ["wait_articles", "done"],
      ["coverage", "done"],
      ["coverage_gate", "skipped"],
      ["coverage_recheck", "skipped"],
      ["settings", "done"],
      ["confirm_go_live", "pending"],
    ]);
    expect(waiting.summary).toMatchObject({
      site: "wagnotes",
      site_name: "Wag Notes",
      staging_url: "https://preview.test/?_atl_site=wagnotes",
      ga4: "G-ABC123XYZ9",
      custom_domain: "wagnotes.com",
      total_articles: 35,
      topics: TOPIC_NAMES.map((topic) => ({ topic, count: 7 })),
      checks: [
        expect.objectContaining({ name: "topics", ok: true }),
        expect.objectContaining({ name: "ga4", ok: true }),
        expect.objectContaining({ name: "ready_group", ok: true }),
      ],
    });
    const will = String((waiting.summary as Record<string, unknown>).will);
    expect(will).toContain("wagnotes.com");
    expect(will).toContain("Live");

    // resume without a token is refused
    const bare = await call(c, "resume_job", { job_id: id });
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain("confirm_token");

    await confirm(c, id);
    const done = await waitFor(id, "done");
    expect(done.steps.slice(-4).map((s) => [s.name, s.status])).toEqual([
      ["confirm_go_live", "done"],
      ["go_live", "done"],
      ["attach", "done"],
      ["verify", "done"],
    ]);
    expect(goLiveMock).toHaveBeenCalledWith("wagnotes");
    expect(attachMock).toHaveBeenCalledWith("wagnotes", "wagnotes.com", "zone-wag");
    // go_live (Staging → Ready) runs before attach, which runs before verify.
    expect(goLiveMock.mock.invocationCallOrder[0]!).toBeLessThan(attachMock.mock.invocationCallOrder[0]!);
    expect(attachMock.mock.invocationCallOrder[0]!).toBeLessThan(verifyMock.mock.invocationCallOrder[0]!);
    expect(publishMock).not.toHaveBeenCalled();
    expect(verifyMock).toHaveBeenCalledWith(
      expect.objectContaining({ customDomain: "wagnotes.com", ga4: "G-ABC123XYZ9" }),
    );
    expect(done.result).toMatchObject({
      site: "wagnotes",
      custom_domain: "wagnotes.com",
      live_url: "https://wagnotes.com",
      extra_hostnames: EXTRAS,
      verify: { all_ok: true },
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    // Every lock is released.
    expect((fake.cols.get("mcp_locks")?.docs ?? []).filter((d) => !String(d._id).startsWith("site-slug:"))).toEqual([]);
  });

  it("settings sets GA4 and the header defaults and ADDS ready to the existing groups", async () => {
    siteConfig = { ...siteConfig, groups: ["pets", "taboola"] };
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    expect(saveMock).toHaveBeenCalledTimes(1);
    const input = saveMock.mock.calls[0]![0];
    expect(input.domain).toBe("wagnotes");
    expect(input.configUpdates).toEqual({
      tracking: { ga4: "G-ABC123XYZ9" },
      theme_logo_height: 62,
      theme_logo_height_footer: 76,
      theme_menu_item_font_size: 15,
      groups: ["pets", "taboola", "ready"],
    });
  });

  it("settings doesn't duplicate ready, uses 56 for a long name, and honours a given header", async () => {
    siteConfig = { ...siteConfig, groups: ["ready", "pets"] };
    const c = await connect(editor);
    const id = await launch(c, args({ site_name: "The Very Long Wag Notes Name", header: { menu_item_font_size: 14 } }));
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    const updates = saveMock.mock.calls[0]![0].configUpdates as Record<string, unknown>;
    expect(updates.groups).toEqual(["ready", "pets"]);
    expect(updates.theme_logo_height).toBe(56);
    expect(updates.theme_logo_height_footer).toBe(76);
    expect(updates.theme_menu_item_font_size).toBe(14);
  });

  it("fill queues the shortfall from current counts: every topic to 3, the site to 32", async () => {
    counts = { "Topic 1": 0, "Topic 2": 1, "Topic 3": 2, "Topic 4": 3, "Topic 5": 3 };
    const c = await connect(editor);
    const id = await launch(c);
    await vi.waitFor(async () => expect(stepStatus(await job(id), "fill")).toBe("done"));
    const added = queue.add.mock.calls.map((call) => call[1]);
    const total = added.reduce((n, d) => n + Number(d.count), 0);
    expect(total).toBe(32 - 9);
    for (const t of TOPIC_NAMES) {
      const queued = added.filter((d) => d.topicName === t).reduce((n, d) => n + Number(d.count), 0);
      expect(counts[t]! + queued, t).toBeGreaterThanOrEqual(3);
    }
    for (const d of added) {
      expect(d).toMatchObject({ siteDomain: "wagnotes", branch: "staging/wagnotes", requestedBy: "mcp:staff@atomiclabs.io" });
    }
  });

  it("fill waits for generation jobs the site already has, then plans from the counts after them", async () => {
    vi.useFakeTimers();
    counts = { "Topic 1": 0, "Topic 2": 0, "Topic 3": 0, "Topic 4": 0, "Topic 5": 0 };
    openQueueJobs = [{ id: "q1", data: { siteDomain: "wagnotes", count: 10 } }];
    const c = await connect(editor);
    const id = await launch(c);
    await vi.advanceTimersByTimeAsync(0);
    expect((await job(id)).current_step).toBe("fill");
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS);
    expect((await job(id)).current_step).toBe("fill");
    expect(queue.add).not.toHaveBeenCalled();
    // The other job finished and wrote 2 articles per topic.
    openQueueJobs = [];
    counts = fullCounts(2);
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS);
    expect(stepStatus(await job(id), "fill")).toBe("done");
    const total = queue.add.mock.calls.reduce((n, call) => n + Number(call[1].count), 0);
    expect(total).toBe(32 - 10);
  });

  it("fill skips with a note after 30 minutes of open jobs, and the coverage gate summary carries the note", async () => {
    vi.useFakeTimers();
    counts = { ...fullCounts(), "Topic 1": 1 };
    openQueueJobs = [{ id: "q1", data: { siteDomain: "wagnotes", count: 10 } }];
    const c = await connect(editor);
    const id = await launch(c);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(FILL_BUSY_WAIT_MS - ARTICLES_POLL_MS);
    expect((await job(id)).current_step).toBe("fill");
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS);
    const fill = (await job(id)).steps.find((st) => st.name === "fill");
    expect(fill?.status).toBe("skipped");
    expect(fill?.detail).toMatch(/30 minutes/);
    expect(queue.add).not.toHaveBeenCalled();
    expect(FILL_BUSY_WAIT_MS).toBe(30 * 60_000);

    openQueueJobs = [];
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS);
    const gate = await job(id);
    expect(gate.status).toBe("waiting_confirm");
    expect(gate.current_step).toBe("coverage_gate");
    expect(String((gate.summary as Record<string, unknown>).fill_note)).toMatch(/30 minutes/);
  });

  it("a fill that can't read the site config fails the job instead of skipping as 'no sources'", async () => {
    siteConfig = null;
    const c = await connect(editor);
    const id = await launch(c);
    const failed = await waitFor(id, "failed");
    expect(stepStatus(failed, "fill")).toBe("failed");
    expect(failed.error).toBe(CONFIG_UNREADABLE);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("coverage with no menu topics (config unreadable) fails the job instead of passing the gate", async () => {
    counts = {};
    const c = await connect(editor);
    const id = await launch(c);
    const failed = await waitFor(id, "failed");
    expect(stepStatus(failed, "coverage")).toBe("failed");
    expect(failed.error).toBe(CONFIG_UNREADABLE);
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("settings with a null config fails instead of saving groups: [ready]; a resume then saves the merged groups", async () => {
    counts = { ...fullCounts(), "Topic 2": 1 };
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "coverage_gate");
    const realConfig = siteConfig;
    siteConfig = null;
    counts = fullCounts(3);
    await confirm(c, id);
    const failed = await waitFor(id, "failed");
    expect(stepStatus(failed, "settings")).toBe("failed");
    expect(failed.error).toBe(CONFIG_UNREADABLE);
    expect(saveMock).not.toHaveBeenCalled();

    siteConfig = realConfig;
    const r = await call(c, "resume_job", { job_id: id });
    expect(r.isError, r.text).toBe(false);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    expect((saveMock.mock.calls[0]![0].configUpdates as Record<string, unknown>).groups).toEqual(["pets", "ready"]);
  });

  it("wait_articles polls the open jobs every 60 s and carries on once they are gone", async () => {
    vi.useFakeTimers();
    // Every topic has 5 (25 in all): the fill tops up 7, and those jobs stay open.
    counts = fullCounts(5);
    addedJobsStayOpen = true;
    const c = await connect(editor);
    const id = await launch(c);
    await vi.advanceTimersByTimeAsync(0);
    expect((await job(id)).current_step).toBe("wait_articles");
    const polls = queue.getJobs.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS);
    expect(queue.getJobs.mock.calls.length).toBe(polls + 1);
    expect((await job(id)).current_step).toBe("wait_articles");
    openQueueJobs = [];
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS);
    const view = await job(id);
    expect(stepStatus(view, "wait_articles")).toBe("done");
    expect(view.status).toBe("waiting_confirm");
    expect(view.current_step).toBe("confirm_go_live");
  });

  it("wait_articles gives up after 45 minutes with a note and the job carries on", async () => {
    vi.useFakeTimers();
    // Every topic has 5 (25 in all): the fill tops up 7, and those jobs stay open.
    counts = fullCounts(5);
    addedJobsStayOpen = true;
    const c = await connect(editor);
    const id = await launch(c);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(ARTICLES_WAIT_MS - ARTICLES_POLL_MS);
    expect((await job(id)).current_step).toBe("wait_articles");
    await vi.advanceTimersByTimeAsync(ARTICLES_POLL_MS + 1);
    const view = await job(id);
    const step = view.steps.find((s) => s.name === "wait_articles");
    expect(step?.status).toBe("skipped");
    expect(step?.detail).toMatch(/45 minutes/);
    expect(view.current_step).toBe("confirm_go_live");
    expect(ARTICLES_POLL_MS).toBe(60_000);
    expect(ARTICLES_WAIT_MS).toBe(45 * 60_000);
  });

  it("coverage short: stops at coverage_gate listing needs_dedicated; resume goes to coverage_recheck without re-creating or re-filling", async () => {
    counts = { ...fullCounts(), "Topic 2": 1, "Topic 4": 2 };
    const c = await connect(editor);
    const id = await launch(c);
    const gate = await waitFor(id, "waiting_confirm", "coverage_gate");
    const summary = gate.summary as Record<string, unknown>;
    expect(summary.needs_dedicated).toEqual([
      { topic: "Topic 2", count: 1 },
      { topic: "Topic 4", count: 2 },
    ]);
    expect(String(summary.next)).toContain("generate_dedicated_article");
    expect(String(summary.next)).toContain("resume_job");
    expect(saveMock).not.toHaveBeenCalled();
    expect(lockRows()).toEqual([]);
    const addsBefore = queue.add.mock.calls.length;

    // The person adds dedicated articles, then confirms.
    counts = fullCounts(3);
    await confirm(c, id);
    const next = await waitFor(id, "waiting_confirm", "confirm_go_live");
    expect(stepStatus(next, "coverage_gate")).toBe("done");
    expect(stepStatus(next, "coverage_recheck")).toBe("done");
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls.length).toBe(addsBefore);
  });

  it("coverage still short at coverage_recheck: the job fails listing the topics, and a later resume continues", async () => {
    counts = { ...fullCounts(), "Topic 3": 0 };
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "coverage_gate");
    await confirm(c, id);
    const failed = await waitFor(id, "failed");
    expect(failed.error).toBe(
      "Still below 3 articles: Topic 3 (0). Add articles with generate_dedicated_article, then resume this job with resume_job.",
    );
    expect(stepStatus(failed, "coverage_recheck")).toBe("failed");

    counts = fullCounts(3);
    const r = await call(c, "resume_job", { job_id: id });
    expect(r.isError, r.text).toBe(false);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("an interrupted job resumes without re-creating the site", async () => {
    index.sites.push({
      domain: "wagnotes",
      status: "Staging",
      staging_branch: "staging/wagnotes",
      preview_url: "https://preview.test/?_atl_site=wagnotes",
      custom_domain: null,
    });
    const old = new Date(Date.now() - 5 * 60_000);
    fake.db.collection("mcp_jobs").docs.push({
      _id: "mcpjob_00000000000000aa",
      owner: editor.email,
      owner_role: editor.role,
      kind: "launch_site",
      input: {
        ...args(),
        vertical_id: "v-pets",
        domain: "wagnotes.com",
        preferred_days: ["Tuesday", "Thursday"],
        zone_id: "zone-wag",
      },
      status: "running",
      steps: [
        { name: "create", status: "done", at: old, output: { staging_url: "https://preview.test/?_atl_site=wagnotes" } },
        { name: "wait_preview", status: "done", at: old },
        { name: "fill", status: "running", at: old },
      ],
      logs: [],
      run_id: "deadrun",
      created_at: old,
      heartbeat_at: old,
      finished_at: null,
    });
    expect((await job("mcpjob_00000000000000aa")).status).toBe("interrupted");
    const c = await connect(editor);
    const r = await call(c, "resume_job", { job_id: "mcpjob_00000000000000aa" });
    expect(r.isError, r.text).toBe(false);
    const view = await waitFor("mcpjob_00000000000000aa", "waiting_confirm", "confirm_go_live");
    expect(createMock).not.toHaveBeenCalled();
    expect(stepStatus(view, "fill")).toBe("done");
  });

  it("go_live re-runs the go-live checks and fails with the refusal when they no longer pass", async () => {
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    // Someone removes the site from the ready group after the summary.
    siteConfig = { ...siteConfig, groups: ["pets"] };
    await confirm(c, id);
    const failed = await waitFor(id, "failed");
    expect(stepStatus(failed, "go_live")).toBe("failed");
    expect(failed.error).toContain("wagnotes isn't ready to go live:");
    expect(failed.error).toContain("ready_group");
    expect(failed.error).toContain("resume_job");
    expect(goLiveMock).not.toHaveBeenCalled();
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("a verify failure is recorded; the job still ends done", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    verifyMock.mockRejectedValue(new Error("socket hang up"));
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    await confirm(c, id);
    const done = await waitFor(id, "done");
    expect(stepStatus(done, "verify")).toBe("done");
    expect(done.result).toMatchObject({ verify: { all_ok: false } });
    expect(errors).toHaveBeenCalledWith("[mcp] launch_site: verify failed:", "wagnotes", expect.any(Error));
    errors.mockRestore();
  });

  it("confirm_go_live fails at summary time when the go-live checks don't pass; a resume after the fix asks again", async () => {
    // The settings save didn't take the ready group (e.g. a stale read).
    saveMock.mockImplementationOnce(async () => ({ status: "ok" }));
    const c = await connect(editor);
    const id = await launch(c);
    const failed = await waitFor(id, "failed");
    expect(stepStatus(failed, "confirm_go_live")).toBe("failed");
    expect(failed.error).toContain("wagnotes isn't ready to go live:");
    expect(failed.error).toContain("ready_group");
    expect(failed.error).toContain("ga4");
    expect(failed.error).toContain("Fix them, then resume this job with resume_job.");
    expect(goLiveMock).not.toHaveBeenCalled();

    siteConfig = { ...siteConfig, groups: ["pets", "ready"], tracking: { ga4: "G-ABC123XYZ9" } };
    const r = await call(c, "resume_job", { job_id: id });
    expect(r.isError, r.text).toBe(false);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it("a coverage_gate token is stale at confirm_go_live", async () => {
    counts = { ...fullCounts(), "Topic 2": 1 };
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "coverage_gate");
    const used = (await job(id)).confirm_token!;
    const spare = (await job(id)).confirm_token!;
    counts = fullCounts(3);
    expect((await call(c, "resume_job", { job_id: id, confirm_token: used })).isError).toBe(false);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    for (const token of [used, spare]) {
      const r = await call(c, "resume_job", { job_id: id, confirm_token: token });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(STALE_TOKEN);
    }
    expect(goLiveMock).not.toHaveBeenCalled();
    expect((await job(id)).status).toBe("waiting_confirm");
  });

  it("an interrupted go_live re-runs it in full, then attaches", async () => {
    indexSite("Staging");
    siteConfig = { ...siteConfig, groups: ["pets", "ready"], tracking: { ga4: "G-ABC123XYZ9" } };
    seedLaunchJob("mcpjob_00000000000000c1", stepsThroughConfirm([["go_live", "running"]]));
    const c = await connect(editor);
    expect((await call(c, "resume_job", { job_id: "mcpjob_00000000000000c1" })).isError).toBe(false);
    const done = await waitFor("mcpjob_00000000000000c1", "done");
    expect(goLiveMock).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
    expect(saveMock).not.toHaveBeenCalled();
    expect(done.result).toMatchObject({ custom_domain: "wagnotes.com", status: "Live" });
  });

  it("an interrupted attach re-runs only attach (go_live isn't repeated)", async () => {
    indexSite("Ready");
    seedLaunchJob(
      "mcpjob_00000000000000c2",
      stepsThroughConfirm([
        ["go_live", "done"],
        ["attach", "running"],
      ]),
    );
    const c = await connect(editor);
    expect((await call(c, "resume_job", { job_id: "mcpjob_00000000000000c2" })).isError).toBe(false);
    const done = await waitFor("mcpjob_00000000000000c2", "done");
    expect(goLiveMock).not.toHaveBeenCalled();
    expect(attachMock).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledWith("wagnotes", "wagnotes.com", "zone-wag");
    expect(stepStatus(done, "verify")).toBe("done");
    expect(lockRows()).toEqual([]);
  });

  it("only the owner can confirm", async () => {
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "confirm_go_live");
    const token = (await job(id)).confirm_token;
    const other = await connect(otherEditor);
    const r = await call(other, "resume_job", { job_id: id, confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(`No job called ${id}`);
    await expect(resumeJob(id, otherEditor, token)).rejects.toThrow(`No job called ${id}`);
  });
});

describe("slug and domain interlock", () => {
  it("an open launch_site job (not in the index yet) blocks create_site and a second launch_site for its slug", async () => {
    seedLaunchJob("mcpjob_00000000000000d1", [{ name: "create", status: "running" }], { stale: false });
    (fake.db.collection("mcp_jobs").docs[0]!.input as Record<string, unknown>).custom_domain = "cooknest.com";
    const msg = '"wagnotes" is already being created by staff@atomiclabs.io (job mcpjob_00000000000000d1, running). Check it with get_job, or cancel it with cancel_job.';

    const createClient = await connect(editor, CREATE_TOOLS);
    const created = await call(createClient, "create_site", {
      slug: "wagnotes",
      site_name: "Wag Notes",
      vertical: "Pets",
      topics: topics(),
    });
    expect(created.isError).toBe(true);
    expect(created.text).toBe(msg);

    const c = await connect(editor);
    const launched = await call(c, "launch_site", args());
    expect(launched.isError).toBe(true);
    expect(launched.text).toBe(msg);
    expect(createMock).not.toHaveBeenCalled();
    expect(jobCount()).toBe(1);
  });
});

describe("settings step save failure", () => {
  it("a 5xx from the save fails the job with a plain message and logs the raw one", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    saveMock.mockResolvedValue({ status: "error", httpStatus: 500, message: "Bad credentials" });
    const c = await connect(editor);
    const id = await launch(c);
    const failed = await waitFor(id, "failed");
    expect(failed.error).toBe("Saving wagnotes's settings failed on the server; try again in a minute.");
    expect(failed.steps.find((st) => st.name === "settings")).toMatchObject({ status: "failed" });
    expect(logged.mock.calls.some((call) => call.some((x) => String(x).includes("Bad credentials")))).toBe(true);
    logged.mockRestore();
  });
});

describe("cancel_job", () => {
  it("cancels a launch waiting at confirm_go_live; the domain can then be launched again, and the job can't be resumed", async () => {
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "confirm_go_live");

    const blocked = await call(c, "launch_site", args({ slug: "wagnotes-two" }));
    expect(blocked.text).toBe(
      `wagnotes.com is already being launched by staff@atomiclabs.io (job ${id}, waiting for confirmation). Check it with get_job, or cancel it with cancel_job.`,
    );

    const r = await call(c, "cancel_job", { job_id: id });
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toEqual({ job_id: id, status: "failed" });
    const view = await job(id);
    expect(view.status).toBe("failed");
    expect(view.error).toBe("Cancelled by staff@atomiclabs.io.");
    expect(view.confirm_token).toBeUndefined();
    // The gate it was waiting at is marked failed, so nothing shows as still waiting.
    expect(view.current_step).toBeNull();
    expect(view.steps.find((st) => st.name === "confirm_go_live")).toMatchObject({ status: "failed", detail: "cancelled" });
    const stored = fake.db.collection("mcp_jobs").docs.find((d) => d._id === id)!;
    expect(stored.cancelled_by).toBe(editor.email);
    expect(stored.cancelled_at).toBeInstanceOf(Date);

    resetRateLimitForTests();
    const again = await launch(c, args({ slug: "wagnotes-two" }));
    expect(again).toMatch(/^mcpjob_/);

    const resumed = await call(c, "resume_job", { job_id: id });
    expect(resumed.isError).toBe(true);
    expect(resumed.text).toBe(`Job ${id} was cancelled, so it can't be resumed. Start a new one.`);
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("cancels an interrupted job; refuses a finished one and another editor's", async () => {
    indexSite("Staging");
    seedLaunchJob("mcpjob_00000000000000e1", [{ name: "create", status: "done" }, { name: "fill", status: "running" }]);
    const other = await connect(otherEditor);
    const notMine = await call(other, "cancel_job", { job_id: "mcpjob_00000000000000e1" });
    expect(notMine.text).toBe("No job called mcpjob_00000000000000e1");

    const c = await connect(editor);
    expect((await call(c, "cancel_job", { job_id: "mcpjob_00000000000000e1" })).isError).toBe(false);
    const cancelled = await job("mcpjob_00000000000000e1");
    expect(cancelled.error).toBe("Cancelled by staff@atomiclabs.io.");
    // The step that was running when it was cut off is marked failed.
    expect(cancelled.steps.find((st) => st.name === "fill")).toMatchObject({ status: "failed", detail: "cancelled" });
    expect(cancelled.current_step).toBeNull();

    const twice = await call(c, "cancel_job", { job_id: "mcpjob_00000000000000e1" });
    expect(twice.isError).toBe(true);
    expect(twice.text).toBe(
      "Job mcpjob_00000000000000e1 is failed. Only a job waiting for confirmation, or an interrupted one, can be cancelled.",
    );
  });

  it("an admin can cancel another person's job; it names the admin and can't be resumed", async () => {
    const c = await connect(editor);
    const id = await launch(c);
    await waitFor(id, "waiting_confirm", "confirm_go_live");

    const a = await connect(admin);
    const r = await call(a, "cancel_job", { job_id: id });
    expect(r.isError, r.text).toBe(false);
    const view = await job(id);
    expect(view.status).toBe("failed");
    expect(view.error).toBe("Cancelled by boss@example.com.");
    expect(fake.db.collection("mcp_jobs").docs.find((d) => d._id === id)!.cancelled_by).toBe(admin.email);

    const resumed = await call(c, "resume_job", { job_id: id });
    expect(resumed.isError).toBe(true);
    expect(resumed.text).toBe(`Job ${id} was cancelled, so it can't be resumed. Start a new one.`);
  });

  it("resume_job refuses on the stored cancelled_by, not on the error text", async () => {
    seedLaunchJob("mcpjob_00000000000000e3", [{ name: "fill", status: "failed" }], { status: "failed" });
    const doc = fake.db.collection("mcp_jobs").docs.find((d) => d._id === "mcpjob_00000000000000e3")!;
    doc.error = "Some other text.";
    doc.cancelled_by = "boss@example.com";
    const c = await connect(editor);
    const r = await call(c, "resume_job", { job_id: "mcpjob_00000000000000e3" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Job mcpjob_00000000000000e3 was cancelled, so it can't be resumed. Start a new one.");
  });

  it("refuses a job that is running now (another replica may be working on it)", async () => {
    seedLaunchJob("mcpjob_00000000000000e2", [{ name: "fill", status: "running" }], { stale: false });
    const c = await connect(editor);
    const r = await call(c, "cancel_job", { job_id: "mcpjob_00000000000000e2" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("is running");
    expect((await job("mcpjob_00000000000000e2")).status).toBe("running");
  });
});

describe("list_my_jobs", () => {
  it("shows only the caller's jobs, newest first, without logs", async () => {
    const now = Date.now();
    const docs = fake.db.collection("mcp_jobs").docs;
    for (const [i, owner] of [editor.email, otherEditor.email, editor.email].entries()) {
      docs.push({
        _id: `mcpjob_00000000000000b${i}`,
        owner,
        owner_role: "editor",
        kind: "create_site",
        input: {},
        status: "done",
        steps: [],
        logs: ["a line"],
        run_id: "r",
        created_at: new Date(now - (10 - i) * 1000),
        heartbeat_at: new Date(now),
        finished_at: new Date(now),
      });
    }
    const c = await connect(viewer);
    const none = await call<{ jobs: unknown[] }>(c, "list_my_jobs");
    expect(none.isError, none.text).toBe(false);
    expect(none.data.jobs).toEqual([]);

    const mine = await call<{ jobs: Array<Record<string, unknown>> }>(await connect(editor), "list_my_jobs");
    expect(mine.data.jobs.map((j) => j.job_id)).toEqual(["mcpjob_00000000000000b2", "mcpjob_00000000000000b0"]);
    expect(mine.data.jobs[0]).not.toHaveProperty("logs");
  });
});
