import type { z } from "zod";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { roleAtLeast, type Role } from "@/lib/access";
import { checkRate } from "./rate-limit";
import { writeAudit } from "./audit";

/** Who is calling a tool. Built per request after the bearer and access checks. */
export interface McpCtx {
  email: string;
  role: Role;
}

export interface ToolDef<S extends z.ZodRawShape> {
  name: string;
  /** Plain English, at most 2 sentences. */
  description: string;
  minRole: Role;
  perMinute: number;
  /** Marks the tool with the MCP `destructiveHint` annotation. */
  destructive?: boolean;
  input: S;
  run: (args: z.infer<z.ZodObject<S>>, ctx: McpCtx) => Promise<unknown>;
}

/** What `defineTool` returns; `buildMcpServer` applies it to each per-request server. */
export interface ToolRegistrar {
  name: string;
  register: (server: McpServer, ctx: McpCtx) => void;
}

/**
 * A tool's response gives up after this long, so that the whole request
 * (bearer + access lookups included) stays inside the 50 s ceiling under
 * CloudGrid's ~60 s gateway limit (CLAUDE.md #38).
 *
 * The timeout only stops waiting: the tool's `run` promise is NOT cancelled
 * and keeps going in the background, so a write may still complete after the
 * client was told it timed out. The message tells the client to check first.
 */
export const TOOL_TIMEOUT_MS = 40_000;

const VIEW_ONLY = "Your access is view-only";
const RATE_LIMITED = "Too many requests, try again in a minute";
const TIMED_OUT = "This is taking longer than expected. It may still finish, so check before retrying.";
const TIMED_OUT_AUDIT = "timed out (may still complete)";
const INTERNAL_ERROR = "Something went wrong on the server. The error was logged.";

/**
 * An error whose message is safe and useful for the person calling the tool
 * (e.g. "No site called x"). It reaches the client verbatim. Any other thrown
 * error is logged and replaced with a generic message.
 */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

class ToolTimeout extends Error {}

function okResult(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value ?? null, null, 2) }] };
}

function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function refusalFor(role: Role, minRole: Role): string {
  return role === "viewer" ? VIEW_ONLY : `This needs ${minRole} access`;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolTimeout(TIMED_OUT)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the client sees and what the audit row records for a failed call. */
function describeFailure(tool: string, err: unknown): { client: string; audit: string } {
  if (err instanceof ToolTimeout) return { client: TIMED_OUT, audit: TIMED_OUT_AUDIT };
  if (err instanceof UserError) return { client: err.message, audit: err.message };
  console.error("[mcp]", tool, err);
  return { client: INTERNAL_ERROR, audit: err instanceof Error ? err.message : String(err) };
}

/**
 * Wrap a tool with the shared rules: role check, per-person rate limit,
 * time ceiling, one JSON text result, errors as `isError`, one audit row per call.
 *
 * Arguments that fail the zod `input` schema are rejected by the SDK before
 * this handler runs, so those calls never reach the wrapper and are not audited.
 */
export function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolRegistrar {
  return {
    name: def.name,
    register(server: McpServer, ctx: McpCtx): void {
      const handler = async (args: z.infer<z.ZodObject<S>>): Promise<CallToolResult> => {
        const started = Date.now();
        let result: CallToolResult;
        let error: string | undefined;
        try {
          if (!roleAtLeast(ctx.role, def.minRole)) {
            throw new UserError(refusalFor(ctx.role, def.minRole));
          }
          if (!checkRate(ctx.email, def.name, def.perMinute)) {
            throw new UserError(RATE_LIMITED);
          }
          const value = await withTimeout(def.run(args, ctx), TOOL_TIMEOUT_MS);
          result = okResult(value);
        } catch (err) {
          const failure = describeFailure(def.name, err);
          error = failure.audit;
          result = errorResult(failure.client);
        }
        await writeAudit({
          email: ctx.email,
          tool: def.name,
          input: args,
          ok: error === undefined,
          ...(error !== undefined ? { error } : {}),
          ms: Date.now() - started,
        });
        return result;
      };

      // MCP's default destructiveHint is true, so non-destructive tools say false explicitly.
      server.registerTool(
        def.name,
        {
          description: def.description,
          inputSchema: def.input,
          annotations: { destructiveHint: def.destructive === true },
        },
        // The SDK's conditional ShapeOutput<S> can't be matched to z.infer<ZodObject<S>>
        // while S is generic; they are the same type for any concrete shape.
        handler as unknown as ToolCallback<S>,
      );
    },
  };
}
