import { getMongoDb } from "../mongo";
import { COLLECTIONS } from "./collections";
import { TimeoutError, withTimeout } from "../with-timeout";

/**
 * Why a caller was (or would be) refused.
 * - `viewer-write`: a viewer sent a write (POST/PUT/PATCH/DELETE) to a gated API path.
 * - `email-unverified`: a sign-in whose Google email isn't verified.
 * - `not-approved`: a sign-in by someone not on the list or the company domain.
 */
export type GateReason = "viewer-write" | "email-unverified" | "not-approved";

/** One gate decision or sign-in worth reporting in Settings → Access. */
export interface GateEvent {
  kind: "would-block" | "blocked" | "signed_in" | "denied_signin";
  who: string;
  method: string;
  path: string;
  ua: string;
  reason?: GateReason;
}

/** One row per who + path + UTC day. */
export interface GateEventRow {
  who: string;
  path: string;
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  kind: GateEvent["kind"];
  method: string;
  ua: string;
  count: number;
  first_seen: Date;
  last_seen: Date;
  reason?: GateReason;
}

interface GateSettingsDoc {
  _id: string;
  paused: boolean;
  by: string;
  at: Date;
}

const SETTINGS_ID = "gate";
const TTL_SECONDS = 30 * 24 * 60 * 60;
const PAUSE_CACHE_MS = 30_000;
/**
 * A stalled pause lookup must not hold up the request. Past this the gate
 * treats it as "not paused" and the Access page shows "unknown".
 */
const PAUSE_TIMEOUT_MS = 1_500;
/** A timed-out lookup (e.g. a cold connect) is retried after 5 s, not 30 s. */
const PAUSE_TIMEOUT_CACHE_MS = 5_000;
const UA_STORE_CHARS = 300;
const LIST_LIMIT = 2000;
const ERROR_LOG_INTERVAL_MS = 60_000;

/** Block rows are batched: at most one Mongo write per this interval. */
const FLUSH_INTERVAL_MS = 10_000;
/** Sign-ins go out quickly: the owner checks "Signed in OK" right after signing in. */
const SIGN_IN_FLUSH_MS = 2_000;
/** In-memory rows kept between flushes; past this, new keys are dropped and counted. */
const MAX_BUFFERED_KEYS = 5_000;

/** One buffered row: who + path + UTC day + kind + reason. */
interface BufferedRow {
  who: string;
  path: string;
  day: string;
  kind: GateEvent["kind"];
  reason?: GateReason;
  method: string;
  ua: string;
  count: number;
  first_seen: Date;
  last_seen: Date;
}

let indexReady: Promise<void> | null = null;
let pauseCache: { value: Promise<boolean | null>; at: number; ttl: number } | null = null;
let lastErrorLogAt = 0;

let buffer = new Map<string, BufferedRow>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushDueAt = 0;
let flushing = false;
let droppedSinceLog = 0;
let lastDropLogAt = 0;

function logThrottled(message: string, detail: unknown): void {
  const now = Date.now();
  if (now - lastErrorLogAt >= ERROR_LOG_INTERVAL_MS) {
    lastErrorLogAt = now;
    console.error(message, detail);
  }
}

/** Forget the index promise, pause cache, event buffer and log throttles (tests). */
export function resetGateEventsState(): void {
  indexReady = null;
  pauseCache = null;
  lastErrorLogAt = 0;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  flushDueAt = 0;
  flushing = false;
  buffer = new Map();
  droppedSinceLog = 0;
  lastDropLogAt = 0;
}

/** Create the unique key and 30-day TTL indexes once per process; never throws. */
function ensureIndexOnce(): Promise<void> {
  if (!indexReady) {
    indexReady = (async (): Promise<void> => {
      try {
        const db = await getMongoDb();
        const events = db.collection(COLLECTIONS.authGateEvents);
        await events.createIndex({ who: 1, path: 1, day: 1 }, { unique: true });
        await events.createIndex({ last_seen: 1 }, { expireAfterSeconds: TTL_SECONDS });
      } catch (err) {
        logThrottled("[auth-gate] event index creation failed", err);
      }
    })();
  }
  return indexReady;
}

function isSignInKind(kind: GateEvent["kind"]): boolean {
  return kind === "signed_in" || kind === "denied_signin";
}

/**
 * Arm the flush timer to fire within `delayMs`. An earlier timer already
 * armed is kept; a later one is pulled forward (a sign-in after block rows).
 * The timer is unref'd so it never keeps the process alive.
 */
function scheduleFlush(delayMs: number): void {
  const due = Date.now() + delayMs;
  if (flushTimer && flushDueAt <= due) return;
  if (flushTimer) clearTimeout(flushTimer);
  flushDueAt = due;
  const timer = setTimeout(onFlushTimer, delayMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  flushTimer = timer;
}

function nextFlushDelay(): number {
  for (const row of buffer.values()) {
    if (isSignInKind(row.kind)) return SIGN_IN_FLUSH_MS;
  }
  return FLUSH_INTERVAL_MS;
}

function onFlushTimer(): void {
  flushTimer = null;
  flushDueAt = 0;
  if (buffer.size === 0) return;
  if (flushing) {
    // One flush at a time: try again a full interval later.
    scheduleFlush(nextFlushDelay());
    return;
  }
  const rows = [...buffer.values()];
  buffer = new Map();
  flushing = true;
  writeRows(rows)
    .catch((err: unknown) => {
      logThrottled(`[auth-gate] event flush failed (${rows.length} rows dropped)`, err);
    })
    .finally(() => {
      flushing = false;
      if (buffer.size > 0) scheduleFlush(nextFlushDelay());
    });
}

/** ONE bulkWrite of upserts for everything buffered since the last flush. */
async function writeRows(rows: BufferedRow[]): Promise<void> {
  await ensureIndexOnce();
  const db = await getMongoDb();
  // Oldest first, so the doc's `kind`/`ua` end up from the latest event.
  rows.sort((a, b) => a.last_seen.getTime() - b.last_seen.getTime());
  await db.collection<GateEventRow>(COLLECTIONS.authGateEvents).bulkWrite(
    rows.map((r) => ({
      updateOne: {
        // The unique index is who + path + day; kind and reason are fields on it.
        filter: { who: r.who, path: r.path, day: r.day },
        update: {
          $inc: { count: r.count },
          $min: { first_seen: r.first_seen },
          $max: { last_seen: r.last_seen },
          $set: {
            kind: r.kind,
            method: r.method,
            ua: r.ua,
            ...(r.reason ? { reason: r.reason } : {}),
          },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
}

function noteDropped(): void {
  droppedSinceLog += 1;
  const now = Date.now();
  if (now - lastDropLogAt >= ERROR_LOG_INTERVAL_MS) {
    lastDropLogAt = now;
    console.error(
      `[auth-gate] event buffer full (${MAX_BUFFERED_KEYS} keys): ${droppedSinceLog} dropped since the last report`,
    );
    droppedSinceLog = 0;
  }
}

/**
 * Count one gate decision or sign-in for the Settings → Access report.
 *
 * Never touches Mongo in the request path: rows are added up in memory by
 * who + path + UTC day + kind + reason and written with one `bulkWrite` at
 * most every 10 s (sign-ins within 2 s). Past 5000 buffered keys new keys are
 * dropped and counted. Returns at once, never throws, never rejects.
 */
export function recordGateEvent(e: GateEvent): void {
  try {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const key = JSON.stringify([e.who, e.path, day, e.kind, e.reason ?? ""]);
    const ua = e.ua.slice(0, UA_STORE_CHARS);
    const row = buffer.get(key);
    if (row) {
      row.count += 1;
      row.last_seen = now;
      row.ua = ua;
      row.method = e.method;
    } else {
      if (buffer.size >= MAX_BUFFERED_KEYS) {
        noteDropped();
        return;
      }
      buffer.set(key, {
        who: e.who,
        path: e.path,
        day,
        kind: e.kind,
        ...(e.reason ? { reason: e.reason } : {}),
        method: e.method,
        ua,
        count: 1,
        first_seen: now,
        last_seen: now,
      });
    }
    scheduleFlush(isSignInKind(e.kind) ? SIGN_IN_FLUSH_MS : FLUSH_INTERVAL_MS);
  } catch {
    // never throw into the request path
  }
}

/**
 * Report rows seen in the last `sinceDays` days, newest first, at most 2000.
 * Pass `kinds` to query sign-ins apart from block rows, so bot noise can't
 * push sign-ins out of the limit.
 */
export async function listGateEvents(p: {
  sinceDays: number;
  kinds?: GateEvent["kind"][];
}): Promise<GateEventRow[]> {
  const since = new Date(Date.now() - p.sinceDays * 24 * 60 * 60 * 1000);
  const filter: { last_seen: { $gte: Date }; kind?: { $in: GateEvent["kind"][] } } = {
    last_seen: { $gte: since },
  };
  if (p.kinds) filter.kind = { $in: p.kinds };
  const db = await getMongoDb();
  return db
    .collection<GateEventRow>(COLLECTIONS.authGateEvents)
    .find(filter, { projection: { _id: 0 } })
    .sort({ last_seen: -1 })
    .limit(LIST_LIMIT)
    .toArray();
}

async function lookupPaused(): Promise<boolean> {
  const db = await getMongoDb();
  const doc = await db
    .collection<GateSettingsDoc>(COLLECTIONS.authGateSettings)
    .findOne({ _id: SETTINGS_ID });
  return doc?.paused === true;
}

/**
 * The pause switch, or `null` when the lookup failed or took longer than
 * 1500 ms. `timedOut` lets the cache retry a timeout after 5 s instead of 30 s.
 */
async function readPaused(): Promise<{ paused: boolean | null; timedOut: boolean }> {
  try {
    return {
      paused: await withTimeout(lookupPaused(), PAUSE_TIMEOUT_MS, "pause lookup"),
      timedOut: false,
    };
  } catch (err) {
    logThrottled("[auth-gate] pause lookup failed", err);
    return { paused: null, timedOut: err instanceof TimeoutError };
  }
}

/** The cached pause lookup (30 s; 5 s after a timeout). `null` = unknown. */
function cachedPause(): Promise<boolean | null> {
  if (!pauseCache || Date.now() - pauseCache.at >= pauseCache.ttl) {
    const entry: { value: Promise<boolean | null>; at: number; ttl: number } = {
      value: Promise.resolve(null),
      at: Date.now(),
      ttl: PAUSE_CACHE_MS,
    };
    entry.value = readPaused().then((r) => {
      if (r.timedOut) entry.ttl = PAUSE_TIMEOUT_CACHE_MS;
      return r.paused;
    });
    pauseCache = entry;
  }
  return pauseCache.value;
}

/**
 * Whether an admin paused the login lock, for the gate. Cached 30 s; false
 * (not paused) on any error or timeout, so a database problem never changes
 * who gets in. A timeout is cached only 5 s.
 */
export async function isGatePaused(): Promise<boolean> {
  try {
    return (await cachedPause()) === true;
  } catch {
    return false;
  }
}

/**
 * The pause switch for the Access page: `null` when the lookup failed or
 * timed out, so the page says "unknown" instead of wrongly showing "not
 * paused". Same cache as `isGatePaused`. Never throws.
 */
export async function readGatePauseState(): Promise<{ paused: boolean | null }> {
  try {
    return { paused: await cachedPause() };
  } catch {
    return { paused: null };
  }
}

/**
 * Pause or resume the login lock. Updates this module's cache, but the
 * middleware runs as its own bundle with its own copy of this cache, so the
 * gate sees the change within the 30 s `isGatePaused` cache, not at once.
 */
export async function setGatePaused(paused: boolean, by: string): Promise<void> {
  const db = await getMongoDb();
  await db.collection<GateSettingsDoc>(COLLECTIONS.authGateSettings).updateOne(
    { _id: SETTINGS_ID },
    { $set: { paused, by, at: new Date() } },
    { upsert: true },
  );
  pauseCache = { value: Promise.resolve(paused), at: Date.now(), ttl: PAUSE_CACHE_MS };
}
