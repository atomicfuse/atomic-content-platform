// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const writeAudit = vi.fn();
vi.mock("../audit", () => ({ writeAudit: (e: unknown): Promise<void> => writeAudit(e) }));

import {
  defineTool,
  UserError,
  TOOL_TIMEOUT_MS,
  type McpCtx,
  type ToolRegistrar,
} from "../define-tool";
import { resetRateLimitForTests } from "../rate-limit";

async function connect(tools: ToolRegistrar[], ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of tools) t.register(server, ctx);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientSide);
  return client;
}

function text(res: unknown): string {
  const r = res as CallToolResult;
  const first = r.content[0];
  return first && first.type === "text" ? first.text : "";
}

const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };
const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };

const echo = defineTool({
  name: "echo",
  description: "Echo the input back.",
  minRole: "viewer",
  perMinute: 60,
  input: { word: z.string() },
  run: async (args) => ({ said: args.word }),
});

describe("defineTool", () => {
  beforeEach(() => {
    resetRateLimitForTests();
    writeAudit.mockReset();
    writeAudit.mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("returns one text content holding pretty JSON", async () => {
    const client = await connect([echo], viewer);
    const res = await client.callTool({ name: "echo", arguments: { word: "hi" } });
    expect(res.isError).toBeFalsy();
    expect((res as CallToolResult).content).toHaveLength(1);
    expect(text(res)).toBe(JSON.stringify({ said: "hi" }, null, 2));
  });

  it("refuses a viewer on an editor tool with 'Your access is view-only'", async () => {
    const run = vi.fn(async () => "done");
    const t = defineTool({
      name: "write_thing",
      description: "Write a thing.",
      minRole: "editor",
      perMinute: 10,
      input: {},
      run,
    });
    const client = await connect([t], viewer);
    const res = await client.callTool({ name: "write_thing", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Your access is view-only");
    expect(run).not.toHaveBeenCalled();
  });

  it("lets an editor run an editor tool", async () => {
    const t = defineTool({
      name: "write_thing",
      description: "Write a thing.",
      minRole: "editor",
      perMinute: 10,
      input: {},
      run: async () => "done",
    });
    const client = await connect([t], editor);
    const res = await client.callTool({ name: "write_thing", arguments: {} });
    expect(res.isError).toBeFalsy();
    expect(text(res)).toBe('"done"');
  });

  it("returns 'Too many requests, try again in a minute' over the rate limit", async () => {
    const t = defineTool({
      name: "limited",
      description: "Limited.",
      minRole: "viewer",
      perMinute: 2,
      input: {},
      run: async () => ({ ok: true }),
    });
    const client = await connect([t], viewer);
    await client.callTool({ name: "limited", arguments: {} });
    await client.callTool({ name: "limited", arguments: {} });
    const res = await client.callTool({ name: "limited", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Too many requests, try again in a minute");
    expect(writeAudit).toHaveBeenCalledTimes(3);
    expect(writeAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tool: "limited",
        ok: false,
        error: "Too many requests, try again in a minute",
      }),
    );
  });

  it("passes a UserError's message to the client verbatim", async () => {
    const t = defineTool({
      name: "boom",
      description: "Throws.",
      minRole: "viewer",
      perMinute: 60,
      input: {},
      run: async () => {
        throw new UserError("No site called nope");
      },
    });
    const client = await connect([t], viewer);
    const res = await client.callTool({ name: "boom", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("No site called nope");
  });

  it("hides any other error behind a generic message, logs it and audits the real one", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const secret = new Error("connect ECONNREFUSED 10.0.0.7:27017");
    const t = defineTool({
      name: "boom",
      description: "Throws.",
      minRole: "viewer",
      perMinute: 60,
      input: {},
      run: async () => {
        throw secret;
      },
    });
    const client = await connect([t], viewer);
    const res = await client.callTool({ name: "boom", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Something went wrong on the server. The error was logged.");
    expect(errSpy).toHaveBeenCalledWith("[mcp]", "boom", secret);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "boom", ok: false, error: "connect ECONNREFUSED 10.0.0.7:27017" }),
    );
    errSpy.mockRestore();
  });

  it("writes exactly one audit row per call, ok or error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = defineTool({
      name: "boom",
      description: "Throws.",
      minRole: "viewer",
      perMinute: 60,
      input: {},
      run: async () => {
        throw new Error("bad");
      },
    });
    const client = await connect([echo, boom], viewer);

    await client.callTool({ name: "echo", arguments: { word: "hi" } });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        email: "friend@gmail.com",
        tool: "echo",
        input: { word: "hi" },
        ok: true,
        ms: expect.any(Number),
      }),
    );

    await client.callTool({ name: "boom", arguments: {} });
    expect(writeAudit).toHaveBeenCalledTimes(2);
    expect(writeAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: "boom", ok: false, error: "bad" }),
    );
  });

  it("audits role refusals and rate-limit refusals too", async () => {
    const t = defineTool({
      name: "write_thing",
      description: "Write a thing.",
      minRole: "editor",
      perMinute: 10,
      input: {},
      run: async () => "done",
    });
    const client = await connect([t], viewer);
    await client.callTool({ name: "write_thing", arguments: {} });
    expect(writeAudit).toHaveBeenCalledTimes(1);
    expect(writeAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: "write_thing", ok: false, error: "Your access is view-only" }),
    );

    const once = defineTool({
      name: "once_a_minute",
      description: "Limited to one call.",
      minRole: "viewer",
      perMinute: 1,
      input: {},
      run: async () => "ok",
    });
    const client2 = await connect([once], viewer);
    await client2.callTool({ name: "once_a_minute", arguments: {} });
    await client2.callTool({ name: "once_a_minute", arguments: {} });
    expect(writeAudit).toHaveBeenCalledTimes(3);
    expect(writeAudit).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ tool: "once_a_minute", ok: true }),
    );
    expect(writeAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tool: "once_a_minute",
        ok: false,
        error: "Too many requests, try again in a minute",
      }),
    );
  });

  it("sets annotations.destructiveHint for destructive tools only", async () => {
    const del = defineTool({
      name: "delete_thing",
      description: "Delete a thing.",
      minRole: "editor",
      perMinute: 20,
      destructive: true,
      input: { id: z.string() },
      run: async () => ({ deleted: true }),
    });
    const client = await connect([echo, del], editor);
    const { tools } = await client.listTools();
    const d = tools.find((t) => t.name === "delete_thing");
    const e = tools.find((t) => t.name === "echo");
    expect(d?.annotations?.destructiveHint).toBe(true);
    expect(e?.annotations?.destructiveHint).not.toBe(true);
    expect(d?.description).toBe("Delete a thing.");
    expect(d?.inputSchema.properties).toHaveProperty("id");
  });

  describe("time ceiling", () => {
    afterEach(() => vi.useRealTimers());

    it("gives up with an error before the gateway limit", async () => {
      expect(TOOL_TIMEOUT_MS).toBe(40_000);
      const slow = defineTool({
        name: "slow",
        description: "Never finishes.",
        minRole: "viewer",
        perMinute: 60,
        input: {},
        run: () => new Promise<never>(() => undefined),
      });
      const client = await connect([slow], viewer);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = client.callTool({ name: "slow", arguments: {} }, undefined, { timeout: 120_000 });
      await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_MS + 1);
      const res = await pending;
      expect(res.isError).toBe(true);
      expect(text(res)).toBe(
        "This is taking longer than expected. It may still finish, so check before retrying.",
      );
      expect(writeAudit).toHaveBeenCalledTimes(1);
      expect(writeAudit).toHaveBeenCalledWith(
        expect.objectContaining({ tool: "slow", ok: false, error: "timed out (may still complete)" }),
      );
    });
  });
});
