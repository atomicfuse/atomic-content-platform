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
const indexMongo = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: async (): Promise<unknown> => ({
    sites: [{ domain: "wagnotes", custom_domain: "wagnotes.com", status: "Live", vertical: "Pets", staging_branch: "staging/wagnotes" }],
  }),
  updateDashboardIndexEntry: (...a: unknown[]): unknown => indexMongo.update(...a),
}));
vi.mock("@/lib/grid-agent-url", () => ({ getAgentUrl: (): string => "http://pipeline.test" }));
vi.mock("@/lib/reference-data", () => ({
  getAllCategories: vi.fn(async () => [{ id: "c1", name: "Pets", iab_code: "1", parent_id: null }]),
  getTopTags: vi.fn(async () => [{ id: "t1", name: "dogs", usage_count: 5 }]),
  getVerticals: vi.fn(async () => [
    { id: "v1", name: "Pets", iab_code: "1" },
    { id: "v2", name: "Travel", iab_code: "2" },
  ]),
}));
const gemini = vi.fn();
vi.mock("@/lib/topic-suggestions", () => ({ requestTopicsFromGemini: (...a: unknown[]): unknown => gemini(...a) }));
const indexGit = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("@/lib/github", () => ({
  updateSiteInIndex: (...a: unknown[]): unknown => indexGit.update(...a),
  listNetworkDirectory: vi.fn(async () => [
    { name: "pets.yaml", type: "file", path: "groups/pets.yaml" },
    { name: "news.yaml", type: "file", path: "groups/news.yaml" },
    { name: "README.md", type: "file", path: "groups/README.md" },
  ]),
}));
const save = vi.fn();
vi.mock("@/lib/site-config-save", () => ({ saveSiteConfigCore: (...a: unknown[]): unknown => save(...a) }));

import { SETUP_TOOLS } from "../tools/setup";
import { resetRateLimitForTests } from "../rate-limit";
import type { McpCtx } from "../define-tool";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of SETUP_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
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

interface Topic { name: string; filter: { category_ids: string[]; tag_ids: string[] } | null; note?: string; rationale?: string }

const NAMES = ["Dog Training", "Cat Care", "Puppy Diaries", "Pet Health", "Adoption Stories"];
const baseArgs = { site_name: "Wag Notes", vertical: "Pets" };

describe("suggest_topics", () => {
  let attempts: Record<string, number>;
  let failPlan: Record<string, number>; // topic -> number of 503s before success (99 = always)

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.GEMINI_API_KEY = "test-key";
    resetRateLimitForTests();
    attempts = {};
    failPlan = {};
    gemini.mockReset();
    gemini.mockResolvedValue(NAMES);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const { topicName } = JSON.parse(init.body) as { topicName: string };
        attempts[topicName] = (attempts[topicName] ?? 0) + 1;
        if (attempts[topicName]! <= (failPlan[topicName] ?? 0)) return new Response("down", { status: 503 });
        return new Response(JSON.stringify({ category_ids: ["c1"], tag_ids: ["t1"], rationale: `fits ${topicName}` }), { status: 200 });
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("returns 5 names each with a filter, retrying a topic that fails twice", async () => {
    failPlan = { "Cat Care": 2 };
    const client = await connect(editor);
    const p = call<{ topics: Topic[] }>(client, "suggest_topics", baseArgs);
    await vi.runAllTimersAsync();
    const r = await p;
    expect(r.isError).toBe(false);
    expect(r.data.topics).toHaveLength(5);
    expect(r.data.topics.every((t) => t.filter?.category_ids[0] === "c1")).toBe(true);
    expect(attempts["Cat Care"]).toBe(3);
    expect(attempts["Dog Training"]).toBe(1);
    expect(gemini.mock.calls[0]![4]).toBe(5);
  });

  it("gives filter null with a note after 3 failed attempts", async () => {
    failPlan = { "Pet Health": 99 };
    const client = await connect(editor);
    const p = call<{ topics: Topic[] }>(client, "suggest_topics", baseArgs);
    await vi.runAllTimersAsync();
    const r = await p;
    const bad = r.data.topics.find((t) => t.name === "Pet Health")!;
    expect(bad.filter).toBeNull();
    expect(bad.note).toMatch(/503/);
    expect(attempts["Pet Health"]).toBe(3);
    expect(r.data.topics.filter((t) => t.filter !== null)).toHaveLength(4);
  });

  it("does not retry a 4xx", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 400 })));
    const client = await connect(editor);
    const p = call<{ topics: Topic[] }>(client, "suggest_topics", { ...baseArgs, count: 4 });
    await vi.runAllTimersAsync();
    const r = await p;
    expect(r.data.topics.every((t) => t.filter === null)).toBe(true);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
  });

  it("stops with a plain message when the category list is empty", async () => {
    const ref = await import("@/lib/reference-data");
    vi.mocked(ref.getAllCategories).mockResolvedValueOnce([]);
    const client = await connect(editor);
    const r = await call(client, "suggest_topics", baseArgs);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("The category list could not be loaded; try again in a minute.");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("stops with a plain message when the tag list is empty", async () => {
    const ref = await import("@/lib/reference-data");
    vi.mocked(ref.getTopTags).mockResolvedValueOnce([]);
    const client = await connect(editor);
    const r = await call(client, "suggest_topics", baseArgs);
    expect(r.text).toBe("The category list could not be loaded; try again in a minute.");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("turns a thrown Gemini or taxonomy error into a plain message and logs it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    gemini.mockRejectedValueOnce(new Error("socket hang up"));
    const client = await connect(editor);
    const r = await call(client, "suggest_topics", baseArgs);
    expect(r.isError).toBe(true);
    expect(r.text).toBe("The AI topic service did not answer; try again in a minute.");
    expect(log).toHaveBeenCalled();
    const ref = await import("@/lib/reference-data");
    vi.mocked(ref.getAllCategories).mockRejectedValueOnce(new Error("aggregator down"));
    const r2 = await call(client, "suggest_topics", baseArgs);
    expect(r2.text).toBe("The AI topic service did not answer; try again in a minute.");
    log.mockRestore();
  });

  it("gives up on a taxonomy call that outlasts the budget", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ref = await import("@/lib/reference-data");
    vi.mocked(ref.getTopTags).mockImplementationOnce(() => new Promise(() => undefined));
    const client = await connect(editor);
    const p = call(client, "suggest_topics", baseArgs);
    await vi.advanceTimersByTimeAsync(38_000);
    const r = await p;
    expect(r.text).toBe("The AI topic service did not answer; try again in a minute.");
    vi.mocked(console.error).mockRestore();
  });

  it("marks a topic still unanswered at the deadline as ran out of time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const { topicName } = JSON.parse(init.body) as { topicName: string };
        if (topicName === "Cat Care") {
          await new Promise((r) => setTimeout(r, 37_500));
          return new Response("down", { status: 503 });
        }
        return new Response(JSON.stringify({ category_ids: ["c1"], tag_ids: [] }), { status: 200 });
      }),
    );
    const client = await connect(editor);
    const p = call<{ topics: Topic[] }>(client, "suggest_topics", baseArgs);
    await vi.runAllTimersAsync();
    const r = await p;
    const slow = r.data.topics.find((t) => t.name === "Cat Care")!;
    expect(slow.filter).toBeNull();
    expect(slow.note).toContain("ran out of time");
    expect(r.data.topics.filter((t) => t.filter !== null)).toHaveLength(4);
  });

  it("refuses a viewer", async () => {
    const client = await connect(viewer);
    const r = await call(client, "suggest_topics", baseArgs);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("view-only");
  });
});

describe("update_site", () => {
  beforeEach(() => {
    resetRateLimitForTests();
    save.mockReset();
    save.mockResolvedValue({ status: "ok" });
    indexGit.update.mockReset();
    indexGit.update.mockResolvedValue({ sites: [] });
    indexMongo.update.mockReset();
    indexMongo.update.mockResolvedValue(undefined);
  });

  it.each([
    ["ATL", "ATL"],
    ["NGC", "NGC"],
    ["none", null],
  ] as const)("sets company %s in the site list (Git and MongoDB) without touching the config", async (company, stored) => {
    const client = await connect(editor);
    const r = await call<{ updated: string[] }>(client, "update_site", { site: "wagnotes.com", company });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.updated).toEqual(["company"]);
    expect(indexGit.update).toHaveBeenCalledWith("wagnotes", { company: stored });
    expect(indexMongo.update).toHaveBeenCalledWith("wagnotes", { company: stored });
    expect(save).not.toHaveBeenCalled();
  });

  it("sets company together with config fields", async () => {
    const client = await connect(editor);
    const r = await call<{ updated: string[] }>(client, "update_site", { site: "wagnotes", ga4: "G-ABC123XYZ9", company: "none" });
    expect(r.data.updated).toEqual(["ga4", "company"]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(indexGit.update).toHaveBeenCalledWith("wagnotes", { company: null });
  });

  it("refuses an unknown company, and a bad config field leaves the company unchanged", async () => {
    const client = await connect(editor);
    const bad = await call(client, "update_site", { site: "wagnotes", company: "ACME" });
    expect(bad.isError).toBe(true);
    const badGa = await call(client, "update_site", { site: "wagnotes", company: "NGC", ga4: "UA-1" });
    expect(badGa.isError).toBe(true);
    expect(indexGit.update).not.toHaveBeenCalled();
  });

  it("maps fields to configUpdates", async () => {
    const client = await connect(editor);
    const r = await call<{ updated: string[] }>(client, "update_site", {
      site: "wagnotes.com",
      ga4: "G-ABC123XYZ9",
      groups: ["pets"],
      vertical: "travel",
      preferred_days: ["Thursday", "Sunday"],
      articles_per_day: 2,
      logo_height: 64,
      logo_height_footer: 40,
      menu_item_font_size: 14,
    });
    expect(r.isError).toBe(false);
    expect(r.data.updated).toEqual(["ga4", "logo_height", "logo_height_footer", "menu_item_font_size", "groups", "vertical", "preferred_days", "articles_per_day"]);
    const input = save.mock.calls[0]![0] as { domain: string; configUpdates: Record<string, unknown> };
    expect(input.domain).toBe("wagnotes");
    expect(input.configUpdates).toMatchObject({
      tracking: { ga4: "G-ABC123XYZ9" },
      groups: ["pets"],
      vertical: "Travel",
      preferredDays: ["Thursday", "Sunday"],
      articlesPerDay: 2,
      theme_logo_height: 64,
      theme_logo_height_footer: 40,
      theme_menu_item_font_size: 14,
    });
  });

  it.each([
    [{ ga4: "UA-1" }, /ga4/],
    [{ logo_height: 100 }, /logo_height/],
    [{ logo_height: 63 }, /even/],
    [{ logo_height: 30 }, /32 to 96/],
    [{ logo_height_footer: 22 }, /24 to 96/],
    [{ menu_item_font_size: 9 }, /10 to 24/],
    [{ menu_item_font_size: 12.5 }, /whole number/],
    [{ vertical: "Gardening" }, /Valid verticals: Pets, Travel/],
    [{}, /Nothing to update/],
  ])("rejects %j", async (extra, pattern) => {
    const client = await connect(editor);
    const r = await call(client, "update_site", { site: "wagnotes", ...extra });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(pattern);
    expect(save).not.toHaveBeenCalled();
  });

  it("lists valid groups for an unknown one", async () => {
    const client = await connect(editor);
    const r = await call(client, "update_site", { site: "wagnotes", groups: ["pets", "bogus"] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("bogus");
    expect(r.text).toContain("news, pets");
  });

  it("turns a failed save into the save's message", async () => {
    save.mockResolvedValue({ status: "error", httpStatus: 400, message: "No staging branch for this site" });
    const client = await connect(editor);
    const r = await call(client, "update_site", { site: "wagnotes", ga4: "G-ABC123XYZ9" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("No staging branch for this site");
  });

  it("a server-side save failure (5xx) is logged, and the person gets a plain message, not the raw error", async () => {
    save.mockResolvedValue({ status: "error", httpStatus: 500, message: "Bad credentials (octokit) sha mismatch" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = await connect(editor);
    const r = await call(client, "update_site", { site: "wagnotes", ga4: "G-ABC123XYZ9" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Saving wagnotes's settings failed on the server; try again in a minute.");
    expect(r.text).not.toContain("Bad credentials");
    expect(logged.mock.calls.some((c) => c.some((a) => String(a).includes("Bad credentials")))).toBe(true);
    logged.mockRestore();
  });

  it("keeps a 409 save message as it is", async () => {
    save.mockResolvedValue({ status: "error", httpStatus: 409, message: "This site already has authors" });
    const client = await connect(editor);
    const r = await call(client, "update_site", { site: "wagnotes", ga4: "G-ABC123XYZ9" });
    expect(r.text).toBe("This site already has authors");
  });

  it("preferred_days takes 1–2 different weekdays, like create_site", async () => {
    const client = await connect(editor);
    for (const days of [[], ["Monday", "Tuesday", "Wednesday"], ["Monday", "Monday"]]) {
      resetRateLimitForTests();
      const r = await call(client, "update_site", { site: "wagnotes", preferred_days: days });
      expect(r.isError, JSON.stringify(days)).toBe(true);
      expect(r.text, JSON.stringify(days)).toBe("preferred_days takes 1–2 different weekdays.");
    }
    expect(save).not.toHaveBeenCalled();
    resetRateLimitForTests();
    const ok = await call(client, "update_site", { site: "wagnotes", preferred_days: ["Friday"] });
    expect(ok.isError, ok.text).toBe(false);
    expect((save.mock.calls[0]![0] as { configUpdates: Record<string, unknown> }).configUpdates.preferredDays).toEqual(["Friday"]);
  });

  it("refuses a viewer", async () => {
    const client = await connect(viewer);
    const r = await call(client, "update_site", { site: "wagnotes", ga4: "G-ABC123XYZ9" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("view-only");
  });
});
