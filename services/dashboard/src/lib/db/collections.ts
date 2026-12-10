import type { Db } from "mongodb";

/** MongoDB collection names for the dashboard read layer. */
export const COLLECTIONS = {
  articles: "articles",
  siteConfigs: "site_configs",
  dashboardIndex: "dashboard_index",
  orgConfig: "org_config",
  groupConfigs: "group_configs",
  overrideConfigs: "override_configs",
  schedulerConfig: "scheduler_config",
  approvedUsers: "approved_users",
  authGateEvents: "auth_gate_events",
  authGateSettings: "auth_gate_settings",
} as const;

/** Ensure indexes exist. Call once at startup or from backfill script. */
export async function ensureReadLayerIndexes(db: Db): Promise<void> {
  const articles = db.collection(COLLECTIONS.articles);
  await articles.createIndex({ domain: 1, branch: 1 });
  await articles.createIndex({ domain: 1, branch: 1, status: 1 });
  await articles.createIndex(
    { domain: 1, slug: 1, branch: 1 },
    { unique: true },
  );

  const dashIdx = db.collection(COLLECTIONS.dashboardIndex);
  await dashIdx.createIndex({ domain: 1 }, { unique: true });
  await dashIdx.createIndex({ status: 1 });

  const siteConfigs = db.collection(COLLECTIONS.siteConfigs);
  await siteConfigs.createIndex({ domain: 1 }, { unique: true });

  const groupConfigs = db.collection(COLLECTIONS.groupConfigs);
  await groupConfigs.createIndex({ groupId: 1 }, { unique: true });

  const overrideConfigs = db.collection(COLLECTIONS.overrideConfigs);
  await overrideConfigs.createIndex({ overrideId: 1 }, { unique: true });

  const approvedUsers = db.collection(COLLECTIONS.approvedUsers);
  await approvedUsers.createIndex({ email: 1 }, { unique: true });

  const authGateEvents = db.collection(COLLECTIONS.authGateEvents);
  await authGateEvents.createIndex({ who: 1, path: 1, day: 1 }, { unique: true });
  await authGateEvents.createIndex(
    { last_seen: 1 },
    { expireAfterSeconds: 30 * 24 * 60 * 60 },
  );
}
