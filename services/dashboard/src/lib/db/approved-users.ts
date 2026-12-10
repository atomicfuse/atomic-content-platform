import { getMongoDb } from "../mongo";
import { COLLECTIONS } from "./collections";

export type Role = "admin" | "editor" | "viewer";

/**
 * What an approved-users row can hold: a role, or `blocked` (no access at
 * all, checked before the company-domain rule). `blocked` is never a Role.
 */
export type ListRole = Role | "blocked";

export interface ApprovedUser {
  email: string;
  role: ListRole;
  added_by: string;
  added_at: Date;
}

const CACHE_TTL_MS = 60_000;

const cache = new Map<string, { value: ApprovedUser | null; at: number }>();
let generation = 0;
let indexReady: Promise<void> | null = null;

/** Create the unique email index once per process; never throws. */
function ensureIndexOnce(): Promise<void> {
  if (!indexReady) {
    indexReady = (async (): Promise<void> => {
      try {
        const db = await getMongoDb();
        await db
          .collection(COLLECTIONS.approvedUsers)
          .createIndex({ email: 1 }, { unique: true });
      } catch (err) {
        console.error("[approved-users] index creation failed", err);
      }
    })();
  }
  return indexReady;
}

/** Trim and lowercase an email so lookups are case-insensitive. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Drop every cached lookup (called after each write, and by tests). */
export function clearApprovedUsersCache(): void {
  generation += 1;
  cache.clear();
}

/** Find one approved user (cached 60 s, misses included). */
export async function getApprovedUser(email: string): Promise<ApprovedUser | null> {
  const key = normalizeEmail(email);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const startedAt = generation;
  const db = await getMongoDb();
  const doc = await db
    .collection<ApprovedUser>(COLLECTIONS.approvedUsers)
    .findOne({ email: key }, { projection: { _id: 0 } });
  const value = doc ?? null;
  if (generation === startedAt) cache.set(key, { value, at: Date.now() });
  return value;
}

/** List every approved user, sorted by email. */
export async function listApprovedUsers(): Promise<ApprovedUser[]> {
  const db = await getMongoDb();
  return db
    .collection<ApprovedUser>(COLLECTIONS.approvedUsers)
    .find({}, { projection: { _id: 0 } })
    .sort({ email: 1 })
    .toArray();
}

/** Add an approved user or change their role (or block them). */
export async function upsertApprovedUser(
  email: string,
  role: ListRole,
  addedBy: string,
): Promise<void> {
  const key = normalizeEmail(email);
  await ensureIndexOnce();
  const db = await getMongoDb();
  await db.collection<ApprovedUser>(COLLECTIONS.approvedUsers).updateOne(
    { email: key },
    {
      $set: { email: key, role, added_by: addedBy },
      $setOnInsert: { added_at: new Date() },
    },
    { upsert: true },
  );
  clearApprovedUsersCache();
}

/** Remove an approved user. */
export async function removeApprovedUser(email: string): Promise<void> {
  const key = normalizeEmail(email);
  const db = await getMongoDb();
  await db.collection<ApprovedUser>(COLLECTIONS.approvedUsers).deleteOne({ email: key });
  clearApprovedUsersCache();
}
