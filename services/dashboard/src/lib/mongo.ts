import { MongoClient } from "mongodb";
import type { Db } from "mongodb";
import { mongoUrl } from "./infra-env";

let clientPromise: Promise<MongoClient> | null = null;
let dbPromise: Promise<Db> | null = null;

/**
 * Lazy, memoized MongoDB connection for the dashboard.
 * Same pattern as content-pipeline's getMongoDb().
 * Reads MONGODB_URL / MONGODB_URI, or DATABASE_MONGODB_URL (cloudgrid.yaml `needs: database`).
 */
export async function getMongoDb(): Promise<Db> {
  if (dbPromise) return dbPromise;

  if (!clientPromise) {
    const url = mongoUrl();
    if (!url) {
      throw new Error(
        "MONGODB_URL (or MONGODB_URI / DATABASE_MONGODB_URL) is required. " +
          "Set it in .env.local for local dev or via cloudgrid secrets.",
      );
    }

    // Small pool: the middleware bundle and the app bundle each load this
    // module and so each hold their own MongoClient (two pools per process).
    // The driver default (100 each) overloaded `grid dev`'s local Mongo
    // tunnel; 10 is plenty for this dashboard. minPoolSize 0 keeps no idle
    // sockets open.
    const client = new MongoClient(url, {
      serverSelectionTimeoutMS: 5_000,
      maxPoolSize: 10,
      minPoolSize: 0,
    });
    clientPromise = client.connect().catch((err) => {
      clientPromise = null; // allow retry on next call
      dbPromise = null;
      throw err;
    });

    /** DB name: explicit env override, or let the driver use the name from
     *  the connection string (e.g. …/sites-platform-e297?authSource=admin).
     *  Avoids hand-parsing MongoDB URLs that `new URL()` can't handle
     *  (replica sets, SRV, etc.). */
    const explicitDb = process.env.MONGODB_DB;
    dbPromise = clientPromise.then((c) =>
      explicitDb ? c.db(explicitDb) : c.db(),
    );
  }

  return dbPromise!;
}

/** Graceful shutdown — for tests. */
export async function closeMongo(): Promise<void> {
  if (!clientPromise) return;
  const client = await clientPromise;
  await client.close();
  clientPromise = null;
  dbPromise = null;
}
