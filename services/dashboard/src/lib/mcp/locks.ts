import { randomBytes } from "node:crypto";
import { getMcpDb, MCP_COLLECTIONS } from "./collections";
import { UserError } from "./define-tool";
import { sleep } from "./timing";

/** What a caller sees when the lock stays taken for longer than it was willing to wait. */
export const LOCK_BUSY_MESSAGE = "Another site is being created right now; try again in a minute.";

/** How often a waiting caller tries the lock again. */
export const LOCK_POLL_MS = 2_000;

interface LockDoc {
  _id: string;
  holder: string;
  expires_at: Date;
  acquired_at: Date;
}

/** A Mongo duplicate-key error (E11000). */
export function isDuplicateKey(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === 11000;
}

/**
 * One atomic attempt. The filter only matches a lock row that has expired, so:
 * no row → the upsert inserts ours; an expired row → we take it over; a live row →
 * the upsert's insert collides on `_id` (E11000) and the lock is busy.
 */
async function tryAcquire(name: string, holder: string, ttlMs: number, renewOwn: boolean): Promise<boolean> {
  const db = await getMcpDb();
  const locks = db.collection<LockDoc>(MCP_COLLECTIONS.locks);
  const now = new Date();
  const expires = new Date(now.getTime() + ttlMs);
  try {
    await locks.findOneAndUpdate(
      { _id: name, expires_at: { $lt: now } },
      { $set: { holder, expires_at: expires, acquired_at: now } },
      { upsert: true },
    );
    return true;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
  if (!renewOwn) return false;
  // A live lock that this same holder took earlier (e.g. a job's run cut off by a restart):
  // take it back and renew it. Only matches while the row is still ours.
  const own = await locks.findOneAndUpdate(
    { _id: name, holder },
    { $set: { expires_at: expires, acquired_at: now } },
  );
  return own !== null;
}

/** Release only if we still hold it: a lock that expired and was taken over stays with its new holder. */
async function release(name: string, holder: string): Promise<void> {
  try {
    const db = await getMcpDb();
    await db.collection<LockDoc>(MCP_COLLECTIONS.locks).deleteOne({ _id: name, holder });
  } catch (err) {
    // The lock then frees itself at `expires_at`.
    console.error("[mcp-lock] release failed:", name, err instanceof Error ? err.message : err);
  }
}

export interface WithLockOptions {
  /** How long to keep trying a taken lock, in ms (default 0: fail at once). */
  waitMs?: number;
  /**
   * A stable id for the caller, e.g. `job:<job id>`. A lock still held under the
   * same holder (left behind by a run that was cut off) is taken back at once
   * instead of waiting for it to expire. Default: a fresh random id per call.
   */
  holder?: string;
}

/**
 * Run `fn` while holding a network-wide lock, shared by every dashboard replica
 * through Mongo. The lock lasts `ttlMs`; after that another caller may take it
 * over, so pick a ttl well above `fn`'s worst case.
 *
 * When the lock is taken, try again every 2 s for up to `waitMs` (default 0),
 * then throw `UserError(LOCK_BUSY_MESSAGE)`.
 */
export async function withLock<T>(
  name: string,
  ttlMs: number,
  fn: () => Promise<T>,
  opts: WithLockOptions = {},
): Promise<T> {
  const holder = opts.holder ?? randomBytes(8).toString("hex");
  const renewOwn = opts.holder !== undefined;
  const deadline = Date.now() + Math.max(0, opts.waitMs ?? 0);

  while (!(await tryAcquire(name, holder, ttlMs, renewOwn))) {
    const left = deadline - Date.now();
    if (left <= 0) throw new UserError(LOCK_BUSY_MESSAGE);
    await sleep(Math.min(LOCK_POLL_MS, left));
  }

  try {
    return await fn();
  } finally {
    await release(name, holder);
  }
}
