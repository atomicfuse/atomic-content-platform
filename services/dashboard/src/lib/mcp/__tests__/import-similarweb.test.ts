// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

vi.mock("../audit", () => ({
  writeAudit: vi.fn(async () => undefined),
  listAudit: vi.fn(async () => []),
}));
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: async (): Promise<unknown> => ({
    sites: [{ domain: "wagnotes", custom_domain: "wagnotes.com", status: "Live" }],
  }),
}));
vi.mock("@/lib/similarweb/store", () => ({ upsertSimilarwebStatuses: vi.fn(async () => undefined) }));

import { upsertSimilarwebStatuses } from "@/lib/similarweb/store";
import { SIMILARWEB_TOOLS } from "../tools/similarweb";
import { resetRateLimitForTests } from "../rate-limit";
import type { McpCtx } from "../define-tool";

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of SIMILARWEB_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call(client: Client, csv: string): Promise<{ isError: boolean; text: string }> {
  const res = (await client.callTool({ name: "import_similarweb", arguments: { csv } })) as CallToolResult;
  const first = res.content[0];
  return { isError: res.isError === true, text: first && first.type === "text" ? first.text : "" };
}

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };

beforeEach(() => {
  resetRateLimitForTests();
  vi.mocked(upsertSimilarwebStatuses).mockClear();
});

describe("import_similarweb", () => {
  it("imports a valid CSV and writes the matched statuses", async () => {
    const client = await connect(editor);
    const r = await call(client, "domain,similarweb,global_rank,monthly_visits\nwagnotes.com,yes,1200,50K\n");
    expect(r.isError).toBe(false);
    const data = JSON.parse(r.text) as { updated: number; unknown: string[] };
    expect(data.updated).toBe(1);
    expect(data.unknown).toEqual([]);
    expect(upsertSimilarwebStatuses).toHaveBeenCalledTimes(1);
    const statuses = vi.mocked(upsertSimilarwebStatuses).mock.calls[0]![0] as unknown[];
    expect(statuses).toHaveLength(1);
  });

  it("names missing columns", async () => {
    const client = await connect(editor);
    const r = await call(client, "foo,bar\na,b\n");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/missing column/);
    expect(upsertSimilarwebStatuses).not.toHaveBeenCalled();
  });

  it("lists unknown domains without failing", async () => {
    const client = await connect(editor);
    const r = await call(client, "domain,similarweb\nwagnotes.com,no\nnope.example,no\n");
    expect(r.isError).toBe(false);
    const data = JSON.parse(r.text) as { updated: number; unknown: string[] };
    expect(data.updated).toBe(1);
    expect(data.unknown).toEqual(["nope.example"]);
  });

  it("rejects a CSV over 1 MB", async () => {
    const client = await connect(editor);
    const r = await call(client, "domain,similarweb\n" + "a".repeat(1024 * 1024 + 1));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/over 1 MB/);
  });

  it("caps csv in the input schema at the 1 MB limit", async () => {
    const client = await connect(editor);
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "import_similarweb")!.inputSchema as {
      properties: Record<string, { maxLength?: number }>;
    };
    expect(schema.properties.csv!.maxLength).toBe(1024 * 1024);
  });

  it("when every row is rejected, gives the first reasons and doesn't mention a preview", async () => {
    const client = await connect(editor);
    const r = await call(
      client,
      "domain,similarweb,global_rank\na.com,yes,\nb.com,maybe,\nc.com,yes,\nd.com,yes,\n",
    );
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/preview/);
    expect(r.text).toMatch(/^Every row was rejected \(4\); nothing was imported\. /);
    expect(r.text).toContain("a.com: 'yes' needs a global rank");
    expect(r.text).toContain("b.com: similarweb must be yes, no or unchecked");
    expect(r.text).toContain("(and 1 more)");
    expect(upsertSimilarwebStatuses).not.toHaveBeenCalled();
  });

  it("refuses viewers", async () => {
    const client = await connect({ email: "friend@gmail.com", role: "viewer" });
    const r = await call(client, "domain,similarweb\nwagnotes.com,yes\n");
    expect(r.isError).toBe(true);
    expect(upsertSimilarwebStatuses).not.toHaveBeenCalled();
  });
});
