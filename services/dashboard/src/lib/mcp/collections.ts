import type { Db } from "mongodb";
import { getMongoDb } from "../mongo";

/** MongoDB collection names for the MCP endpoint. */
export const MCP_COLLECTIONS = {
  clients: "mcp_clients",
  authCodes: "mcp_auth_codes",
  tokens: "mcp_tokens",
  confirmations: "mcp_confirmations",
  consents: "mcp_oauth_consents",
  audit: "mcp_audit",
  jobs: "mcp_jobs",
  locks: "mcp_locks",
} as const;

/** How long MCP audit rows are kept. */
export const AUDIT_TTL_S = 180 * 24 * 3600;

/** How long finished MCP jobs are kept. */
export const JOB_TTL_S = 30 * 24 * 3600;

/** Create the MCP indexes (idempotent). TTL indexes expire on `expires_at`. */
export async function ensureMcpIndexes(db: Db): Promise<void> {
  await db.collection(MCP_COLLECTIONS.clients).createIndex({ client_id: 1 }, { unique: true });

  const codes = db.collection(MCP_COLLECTIONS.authCodes);
  await codes.createIndex({ code_hash: 1 }, { unique: true });
  await codes.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });

  const tokens = db.collection(MCP_COLLECTIONS.tokens);
  await tokens.createIndex({ token_hash: 1 }, { unique: true });
  await tokens.createIndex({ email: 1 });
  await tokens.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });

  const confirmations = db.collection(MCP_COLLECTIONS.confirmations);
  await confirmations.createIndex({ token_hash: 1 }, { unique: true });
  await confirmations.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });

  const consents = db.collection(MCP_COLLECTIONS.consents);
  await consents.createIndex({ nonce_hash: 1 }, { unique: true });
  await consents.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });

  const audit = db.collection(MCP_COLLECTIONS.audit);
  await audit.createIndex({ email: 1, at: -1 });
  // TTL: audit rows go after 180 days. Also serves the newest-first sort.
  await audit.createIndex({ at: 1 }, { expireAfterSeconds: AUDIT_TTL_S });

  const jobs = db.collection(MCP_COLLECTIONS.jobs);
  await jobs.createIndex({ owner: 1, created_at: -1 });
  await jobs.createIndex({ status: 1 });
  // TTL: finished jobs go after 30 days. Unfinished jobs have no `finished_at` and stay.
  await jobs.createIndex({ finished_at: 1 }, { expireAfterSeconds: JOB_TTL_S });

  // Locks are keyed by `_id` (the lock name); expired rows are also taken over before the TTL sweep.
  await db.collection(MCP_COLLECTIONS.locks).createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
}

let indexesReady: Promise<void> | null = null;

/** Run `ensureMcpIndexes` once per process; a failure is retried on next call. */
export function ensureMcpIndexesOnce(db: Db): Promise<void> {
  if (!indexesReady) {
    indexesReady = ensureMcpIndexes(db).catch((err: unknown) => {
      indexesReady = null;
      throw err;
    });
  }
  return indexesReady;
}

/** Mongo handle with MCP indexes guaranteed. Use before the first write. */
export async function getMcpDb(): Promise<Db> {
  const db = await getMongoDb();
  await ensureMcpIndexesOnce(db);
  return db;
}

/** Test helper. */
export function resetMcpIndexesForTests(): void {
  indexesReady = null;
}
