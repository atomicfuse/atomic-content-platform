// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));
vi.mock("../audit", () => ({
  writeAudit: vi.fn(async () => undefined),
  listAudit: vi.fn(async () => []),
}));
vi.mock("node:dns/promises", () => ({ resolve4: vi.fn() }));

import { resolve4 } from "node:dns/promises";
import { VETTING_TOOLS } from "../tools/vetting";
import { MCP_TOOLS } from "../server";
import { getMcpJob, resetJobsForTests, type McpJobView } from "../jobs";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import type { McpCtx } from "../define-tool";
import type { VetResult } from "@/lib/domain-vetting/vet";
import { resetWaybackPacerForTests } from "@/lib/domain-vetting/wayback";
import { DECEMBER, fixtureDns, fixtureFetch } from "@/lib/domain-vetting/__tests__/fixtures";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of VETTING_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call(client: Client, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const res = (await client.callTool({ name: "vet_domains", arguments: args })) as CallToolResult;
  const first = res.content[0];
  return { isError: res.isError === true, text: first && first.type === "text" ? first.text : "" };
}

/** Let the background job run, moving the fake clock through its pauses. */
async function finish(jobId: string): Promise<McpJobView> {
  for (let i = 0; i < 500; i += 1) {
    await vi.advanceTimersByTimeAsync(5_000);
    const view = await getMcpJob(jobId, editor);
    if (view.status !== "running") return view;
  }
  throw new Error("job did not finish");
}

interface JobResult {
  results: VetResult[];
  slack_text: string;
}

let fetchMock: ReturnType<typeof fixtureFetch>;

beforeEach(() => {
  fake.cols.clear();
  resetMcpIndexesForTests();
  resetJobsForTests();
  resetRateLimitForTests();
  resetWaybackPacerForTests();
  // Only setTimeout: the job heartbeat (setInterval) stays real and unref'd.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fetchMock = fixtureFetch(DECEMBER);
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(resolve4).mockImplementation(fixtureDns(DECEMBER) as unknown as typeof resolve4);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("vet_domains", () => {
  it("is registered on the MCP server", () => {
    expect(MCP_TOOLS.map((t) => t.name)).toContain("vet_domains");
  });

  it("returns a job id at once; the job ends with verdicts and a Slack text block", async () => {
    const client = await connect(editor);
    const r = await call(client, {
      domains: ["TotemContent.com", "tanggera.com", "justladycake.com"],
      majestic: [
        { domain: "totemcontent.com", tf: 14, last_title: "Totem Content" },
        { domain: "justladycake.com", tf: 11 },
      ],
    });
    expect(r.isError).toBe(false);
    const started = JSON.parse(r.text) as { job_id: string; domains: string[]; note: string };
    expect(started.job_id).toMatch(/^mcpjob_[0-9a-f]{16}$/);
    expect(started.domains).toEqual(["totemcontent.com", "tanggera.com", "justladycake.com"]);
    expect(started.note).toMatch(/get_job/);
    expect(started.note).toContain("about 9 minutes (about 3 a domain; longer while another vetting job or backlinks run uses the Wayback Machine)");

    const view = await finish(started.job_id);
    expect(view.status).toBe("done");
    expect(view.kind).toBe("vet_domains");
    expect(view.steps.map((s) => [s.name, s.status])).toEqual([
      ["vet totemcontent.com", "done"],
      ["vet tanggera.com", "done"],
      ["vet justladycake.com", "done"],
    ]);
    const result = view.result as JobResult;
    expect(result.results.map((x) => [x.domain, x.verdict])).toEqual([
      ["totemcontent.com", "buy"],
      ["tanggera.com", "avoid"],
      ["justladycake.com", "buy_with_note"],
    ]);
    expect(result.slack_text).toContain("BUY\n• totemcontent.com (TF 14): clean archive history");
    expect(result.slack_text).toContain("BUY, with a note\n• justladycake.com (TF 11):");
    expect(result.slack_text).toContain("AVOID\n• tanggera.com:");
    expect(result.slack_text).not.toMatch(/google|optional/i);
  });

  it("uses the Majestic data from the browser step (TF in the Slack line, CJK last title → avoid)", async () => {
    const client = await connect(editor);
    const r = await call(client, {
      domains: ["totemcontent.com", "justladycake.com"],
      majestic: [
        { domain: "TotemContent.com", tf: 14, last_title: "Totem Content" },
        { domain: "justladycake.com", tf: 12, last_title: "万博体育官方网站" },
      ],
    });
    expect(r.isError).toBe(false);
    const view = await finish((JSON.parse(r.text) as { job_id: string }).job_id);
    const result = view.result as JobResult;
    expect(result.results.map((x) => x.verdict)).toEqual(["buy", "avoid"]);
    expect(result.slack_text).toContain("• totemcontent.com (TF 14): clean archive history");
    expect(result.slack_text).toContain("• justladycake.com (TF 12): the last title Majestic saw looks like gambling");
  });

  it("sends only the domain name to the Safe Browsing endpoint", async () => {
    const client = await connect(editor);
    const r = await call(client, { domains: ["totemcontent.com"] });
    await finish((JSON.parse(r.text) as { job_id: string }).job_id);
    const sb = fetchMock.mock.calls.filter(([u]) => String(u).includes("transparencyreport.google.com"));
    expect(sb.map(([u]) => String(u))).toEqual([
      "https://transparencyreport.google.com/transparencyreport/api/v3/safebrowsing/status?site=totemcontent.com",
    ]);
    expect(sb[0]![1]?.body).toBeUndefined();
  });

  it("vets a repeated domain once, and drops a leading www. like the script", async () => {
    const client = await connect(editor);
    const r = await call(client, { domains: ["totemcontent.com", "TOTEMCONTENT.COM", "www.totemcontent.com"] });
    const started = JSON.parse(r.text) as { job_id: string; domains: string[] };
    expect(started.domains).toEqual(["totemcontent.com"]);
    const view = await finish(started.job_id);
    expect(view.steps).toHaveLength(1);
  });

  it("without Majestic data a clean domain is BUY, with a note", async () => {
    const client = await connect(editor);
    const r = await call(client, { domains: ["totemcontent.com"] });
    const view = await finish((JSON.parse(r.text) as { job_id: string }).job_id);
    const result = view.result as JobResult;
    expect(result.results[0]!.verdict).toBe("buy_with_note");
    expect(result.slack_text).toContain("• totemcontent.com: no backlink data; check Majestic by hand");
  });

  it("rejects bad input: not a hostname, none, or more than 20", async () => {
    const client = await connect(editor);
    expect((await call(client, { domains: ["not a domain"] })).isError).toBe(true);
    expect((await call(client, { domains: ["https://totemcontent.com/"] })).isError).toBe(true);
    expect((await call(client, { domains: [] })).isError).toBe(true);
    const many = Array.from({ length: 21 }, (_, i) => `site${i}.com`);
    expect((await call(client, { domains: many })).isError).toBe(true);
    expect(fake.cols.get("mcp_jobs")?.docs ?? []).toHaveLength(0);
  });

  it("refuses Majestic rows for domains that aren't in the list", async () => {
    const client = await connect(editor);
    const r = await call(client, { domains: ["totemcontent.com"], majestic: [{ domain: "other.com", tf: 20 }] });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Majestic data for other.com, but it isn't in domains");
  });

  it("refuses viewers", async () => {
    const client = await connect({ email: "friend@gmail.com", role: "viewer" });
    const r = await call(client, { domains: ["totemcontent.com"] });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Your access is view-only");
  });
});
