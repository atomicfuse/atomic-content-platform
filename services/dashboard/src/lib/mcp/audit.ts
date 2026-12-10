import { getMcpDb, MCP_COLLECTIONS } from "./collections";

export interface AuditRow {
  email: string;
  tool: string;
  input: unknown;
  ok: boolean;
  error?: string;
  ms: number;
  at: Date;
}

const SENSITIVE = /token|secret|password|key/i;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE.test(k) ? "[redacted]" : redact(v);
    }
    return out;
  }
  return value;
}

/** Record a tool call. Never throws. */
export async function writeAudit(e: {
  email: string;
  tool: string;
  input: unknown;
  ok: boolean;
  error?: string;
  ms: number;
}): Promise<void> {
  try {
    const db = await getMcpDb();
    await db.collection(MCP_COLLECTIONS.audit).insertOne({
      email: e.email,
      tool: e.tool,
      input: redact(e.input),
      ok: e.ok,
      ...(e.error !== undefined ? { error: e.error } : {}),
      ms: e.ms,
      at: new Date(),
    });
  } catch (err) {
    console.error("[mcp-audit] write failed:", err instanceof Error ? err.message : err);
  }
}

export async function listAudit(p: { email?: string; limit: number }): Promise<AuditRow[]> {
  const db = await getMcpDb();
  const docs = await db
    .collection(MCP_COLLECTIONS.audit)
    .find(p.email ? { email: p.email } : {})
    .sort({ at: -1 })
    .limit(p.limit)
    .toArray();
  return docs.map((d) => ({
    email: d.email as string,
    tool: d.tool as string,
    input: d.input,
    ok: d.ok as boolean,
    ...(d.error !== undefined ? { error: d.error as string } : {}),
    ms: d.ms as number,
    at: d.at as Date,
  }));
}
