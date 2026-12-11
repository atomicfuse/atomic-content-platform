import { createHash } from "node:crypto";
import { getMcpDb, MCP_COLLECTIONS } from "./collections";
import { hashToken, newToken } from "./tokens";

const CONFIRM_TTL_MS = 10 * 60 * 1000;

/** What a tool says when a two-step confirm token is used up, expired or for something else. */
export const CONFIRM_FAILED = "That confirmation expired or doesn't match. Ask again.";

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = stable((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** JSON with keys sorted recursively. */
export function stableJson(value: unknown): string {
  return JSON.stringify(stable(value)) ?? "null";
}

function inputHash(input: unknown): string {
  return createHash("sha256").update(stableJson(input)).digest("hex");
}

export async function createConfirm(email: string, tool: string, input: unknown): Promise<string> {
  const db = await getMcpDb();
  const token = newToken("cf");
  await db.collection(MCP_COLLECTIONS.confirmations).insertOne({
    token_hash: hashToken(token),
    email,
    tool,
    input_hash: inputHash(input),
    expires_at: new Date(Date.now() + CONFIRM_TTL_MS),
  });
  return token;
}

/** Single use: an atomic find-and-delete that matches email, tool and input exactly. */
export async function useConfirm(
  token: string,
  email: string,
  tool: string,
  input: unknown,
): Promise<boolean> {
  const db = await getMcpDb();
  const doc = await db.collection(MCP_COLLECTIONS.confirmations).findOneAndDelete({
    token_hash: hashToken(token),
    email,
    tool,
    input_hash: inputHash(input),
  });
  if (!doc) return false;
  return (doc.expires_at as Date).getTime() > Date.now();
}
