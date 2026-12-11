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

const index = {
  sites: [
    { domain: "sunsetfare", custom_domain: "sunsetfare.com", status: "Live", vertical: "Food", staging_branch: "staging/sunsetfare" },
    { domain: "comebackradio", custom_domain: "comebackradio.com", status: "Live", vertical: "Music", staging_branch: "staging/comebackradio" },
    { domain: "newsite", custom_domain: null, status: "Staging", vertical: "Food", staging_branch: "staging/newsite" },
  ],
};
vi.mock("@/lib/db/dashboard-index", () => ({ getDashboardIndex: async (): Promise<unknown> => index }));

const configs: Record<string, Record<string, unknown>> = {
  sunsetfare: { brief: { topics: ["World Cuisine", "Desserts & Baking"] } },
  comebackradio: { brief: { topics_v2: [{ name: "Live Music" }] } },
};
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: async (domain: string): Promise<unknown> => configs[domain] ?? null,
  listSiteConfigEntries: async (): Promise<unknown> => [],
}));

const articlesBySite: Record<string, Array<Record<string, unknown>>> = {
  sunsetfare: [
    { slug: "easy-birria-tacos-recipe", title: "Easy Birria Tacos Recipe", status: "published", topics: ["World Cuisine"] },
    { slug: "birria-draft", title: "Birria Tacos Draft", status: "draft", topics: ["World Cuisine"] },
  ],
  comebackradio: [{ slug: "live-music-tonight", title: "Live Music Tonight", status: "published", topics: ["Live Music"] }],
};
vi.mock("@/lib/db/articles", () => ({
  getArticlesMeta: async (domain: string, branch: string): Promise<unknown> =>
    branch === "main" ? [] : (articlesBySite[domain] ?? []),
}));
vi.mock("@/lib/pending-scan", () => ({ comparePendingForSite: vi.fn() }));
vi.mock("@/lib/pipeline-reads", () => ({
  PipelineReadError: class PipelineReadError extends Error {},
  loadAllSiteChecks: vi.fn(),
  loadAllSiteStats: vi.fn(),
  loadJob: vi.fn(),
  loadQueueJobs: vi.fn(),
  loadSiteChecks: vi.fn(),
  loadSiteCosts: vi.fn(),
  loadSiteStats: vi.fn(),
}));

import { BACKLINK_TOOLS } from "../tools/backlinks";
import { MCP_TOOLS } from "../server";
import { getMcpJob } from "../jobs";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import type { McpCtx } from "../define-tool";
import { resetWaybackPacerForTests } from "@/lib/domain-vetting/wayback";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };

/** url -> status; anything absent is a 404. */
let statuses: Record<string, number> = {};
const fetchMock = vi.fn(async (url: string): Promise<Response> => {
  if (url.startsWith("https://web.archive.org/")) {
    return Response.json([["original"], ["http://comebackradio.com/index"], ["http://comebackradio.com/live-music-tonight"]]);
  }
  return new Response(null, { status: statuses[url] ?? 404 });
});

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of BACKLINK_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call(
  client: Client,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: Record<string, unknown>; text: string }> {
  const res = (await client.callTool({ name: "build_backlink_redirects", arguments: args })) as CallToolResult;
  const first = res.content[0];
  const text = first && first.type === "text" ? first.text : "";
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* error text */
  }
  return { isError: res.isError === true, data, text };
}

interface JobResult {
  dropped_summary: Record<string, unknown>;
  review: Array<Record<string, unknown>>;
  left_as_404: Array<Record<string, unknown>>;
  left_alone: Array<Record<string, unknown>>;
  notes: Array<Record<string, unknown>>;
  csv: string;
}

async function finished(jobId: string): Promise<JobResult> {
  await vi.waitFor(async () => expect((await getMcpJob(jobId, editor)).status).toBe("done"));
  return (await getMcpJob(jobId, editor)).result as JobResult;
}

beforeEach(() => {
  resetWaybackPacerForTests();
  resetRateLimitForTests();
  resetMcpIndexesForTests();
  fake.cols.clear();
  statuses = {};
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("build_backlink_redirects", () => {
  it("is registered on the server, needs editor and is not destructive", async () => {
    expect(MCP_TOOLS.map((t) => t.name)).toContain("build_backlink_redirects");
    const c = await connect(editor);
    const { tools } = await c.listTools();
    const tool = tools.find((t) => t.name === "build_backlink_redirects")!;
    expect(tool.annotations?.destructiveHint).toBe(false);

    const v = await call(await connect(viewer), { sites: [{ site: "sunsetfare" }] });
    expect(v).toMatchObject({ isError: true, text: "Your access is view-only" });
  });

  it("returns a job_id at once; the job leaves real pages alone, drops failed targets, and the CSV has only kept rows", async () => {
    statuses = {
      "https://sunsetfare.com/": 200,
      "https://sunsetfare.com/easy-birria-tacos-recipe": 200,
      "https://sunsetfare.com/about": 200,
      "https://sunsetfare.com/category/desserts-%26-baking": 404,
    };
    const c = await connect(editor);
    const res = await call(c, {
      sites: [
        {
          site: "sunsetfare.com",
          old_urls: [
            { url: "https://sunsetfare.com/recipes/birria-tacos", ref_domains: 4 },
            { url: "https://sunsetfare.com/about", ref_domains: 2 },
            { url: "https://sunsetfare.com/desserts-baking", ref_domains: 1 },
            { url: "https://sunsetfare.com/agency", ref_domains: 1 },
            { url: "https://sunsetfare.com/?s=pdfvce", ref_domains: 6 },
          ],
        },
      ],
    });
    expect(res.isError).toBe(false);
    expect(res.data.job_id).toMatch(/^mcpjob_/);
    expect(String(res.data.note)).toContain("get_job");

    const out = await finished(String(res.data.job_id));
    expect(out.review).toEqual([
      expect.objectContaining({ host: "sunsetfare.com", from: "/recipes/birria-tacos", to: "/easy-birria-tacos-recipe", match: "article", ref_domains: 4 }),
      expect.objectContaining({ host: "sunsetfare.com", from: "/agency", to: "/", match: "home", ref_domains: 1 }),
    ]);
    expect(out.left_alone).toEqual([
      { host: "sunsetfare.com", url: "https://sunsetfare.com/about", reason: "real page on the new site (200)" },
    ]);
    expect(out.dropped_summary).toEqual({
      "sunsetfare.com": { "site search URL": { count: 1, examples: ["https://sunsetfare.com/?s=pdfvce"] } },
    });
    expect(out.left_as_404).toEqual([
      {
        host: "sunsetfare.com",
        url: "https://sunsetfare.com/desserts-baking",
        reason: "target /category/desserts-&-baking returned 404, not 200",
      },
    ]);
    expect(out.csv).toBe(
      [
        "sunsetfare.com/recipes/birria-tacos,https://sunsetfare.com/easy-birria-tacos-recipe,301,FALSE,TRUE,FALSE,FALSE",
        "sunsetfare.com/recipes/birria-tacos/,https://sunsetfare.com/easy-birria-tacos-recipe,301,FALSE,TRUE,FALSE,FALSE",
        "sunsetfare.com/agency,https://sunsetfare.com/,301,FALSE,TRUE,FALSE,FALSE",
        "sunsetfare.com/agency/,https://sunsetfare.com/,301,FALSE,TRUE,FALSE,FALSE",
        "",
      ].join("\n"),
    );
    expect(out.csv).not.toContain("/about");
    expect(out.csv).not.toContain("desserts");

    // Only GET/HEAD checks: nothing is ever written to Cloudflare.
    for (const [url, init] of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(["HEAD", "GET"]).toContain(init.method);
      expect(url).not.toContain("cloudflare.com");
    }
    const job = await getMcpJob(String(res.data.job_id), editor);
    expect(job.steps.map((s) => [s.name, s.status])).toEqual([["site:sunsetfare", "done"]]);
  });

  it("falls back to the Wayback list per site and marks those rows as weaker", async () => {
    statuses = { "https://comebackradio.com/": 200, "https://comebackradio.com/live-music-tonight": 200 };
    const c = await connect(editor);
    const res = await call(c, { sites: [{ site: "comebackradio" }] });
    const out = await finished(String(res.data.job_id));
    expect(out.review).toEqual([
      expect.objectContaining({ from: "/index", to: "/", note: "weaker: no backlink data", ref_domains: null }),
    ]);
    expect(out.left_alone).toEqual([
      expect.objectContaining({ url: "http://comebackradio.com/live-music-tonight", reason: "real page on the new site (article)" }),
    ]);
    expect(out.notes).toEqual([{ host: "comebackradio.com", note: "weaker: no backlink data" }]);
  });

  it("refuses a site without a domain, an unknown site, a repeated site and too many sites", async () => {
    const c = await connect(editor);
    const noDomain = await call(c, { sites: [{ site: "newsite" }] });
    expect(noDomain.isError).toBe(true);
    expect(noDomain.text).toContain("attach a domain first");

    const unknown = await call(c, { sites: [{ site: "nope" }] });
    expect(unknown).toMatchObject({ isError: true, text: "No site called nope" });

    const twice = await call(c, { sites: [{ site: "sunsetfare" }, { site: "sunsetfare.com" }] });
    expect(twice.isError).toBe(true);
    expect(twice.text).toContain("more than once");

    const many = await call(c, { sites: Array.from({ length: 11 }, () => ({ site: "sunsetfare" })) });
    expect(many.isError).toBe(true);

    const longUrl = await call(c, { sites: [{ site: "sunsetfare", old_urls: [{ url: `/${"a".repeat(500)}`, ref_domains: 1 }] }] });
    expect(longUrl.isError).toBe(true);

    const tooManyUrls = await call(c, {
      sites: [{ site: "sunsetfare", old_urls: Array.from({ length: 501 }, (_, i) => ({ url: `/p${i}`, ref_domains: 1 })) }],
    });
    expect(tooManyUrls.isError).toBe(true);
    expect(fake.cols.get("mcp_jobs")?.docs ?? []).toHaveLength(0);
  });

  it("caps one call at 2,000 old URLs in total across its sites", async () => {
    const c = await connect(editor);
    const sites = Array.from({ length: 5 }, (_, s) => ({
      site: `site${s}`,
      old_urls: Array.from({ length: 401 }, (_, i) => ({ url: `/p${i}`, ref_domains: 1 })),
    }));
    const r = await call(c, { sites });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("At most 2,000 old URLs per call (you gave 2005); split the sites over more calls.");
    expect(fake.cols.get("mcp_jobs")?.docs ?? []).toHaveLength(0);
  });
});
