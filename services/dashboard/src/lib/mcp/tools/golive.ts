import { z } from "zod";
import { Octokit } from "@octokit/rest";
import { getSiteConfig } from "@/lib/db/site-configs";
import { getGroupConfig, getOrgConfig } from "@/lib/db/configs";
import { comparePendingForSite } from "@/lib/pending-scan";
import type { PendingSummary } from "@/lib/pending-changes";
import { goLiveCore } from "@/lib/site-domain";
import { publishStagingToProductionCore } from "@/lib/publish-staging";
import { inheritedTracking } from "@/lib/tracking-ids";
import { verifyLiveSite, type LiveVerifyResult } from "@/lib/live-verify";
import { isGridSiteConfig } from "@/lib/grid-config";
import { resolveTopicSlugs } from "@/lib/grid-slugs";
import type { DashboardSiteEntry } from "@/types/dashboard";
import { defineTool, UserError, type ToolRegistrar } from "../define-tool";
import { findSite } from "../site-id";
import { CONFIRM_FAILED, createConfirm, useConfirm } from "../confirm";
import { registerJobKind, startJob, type JobHandle } from "../jobs";
import { LOCK_BUSY_MESSAGE, withLock } from "../locks";
import { computeTopicCoverage, groupsOf, loadArticles, topicsOf } from "./read";

const SITE_HELP = "Site slug or domain, e.g. wagnotes or wagnotes.com";
const COMPARE_FAILED = "Couldn't compare staging with the live site right now. Try again in a minute.";
const NO_GITHUB = "The server can't read the network repo right now (no GitHub access configured).";

/** The site bar: every menu topic needs at least this many articles before going live. Shared with launch_site. */
export const MIN_PER_TOPIC = 3;
/** The group a site must be in to go live. Shared with launch_site. */
export const READY_GROUP = "ready";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireStagingBranch(entry: DashboardSiteEntry): string {
  if (!entry.staging_branch) throw new UserError(`${entry.domain} has no staging branch`);
  return entry.staging_branch;
}

async function siteConfigOf(entry: DashboardSiteEntry): Promise<Record<string, unknown> | null> {
  return getSiteConfig(entry.domain, entry.staging_branch ?? undefined);
}

interface Inheritance {
  org: Record<string, unknown> | null;
  groups: Array<{ id: string; config: Record<string, unknown> | null }>;
}

/** The org config and the site's group configs, in the site's group order (the seed-kv chain). */
async function loadInheritance(config: Record<string, unknown> | null): Promise<Inheritance> {
  const groups = groupsOf(config);
  const [org, ...groupConfigs] = await Promise.all([getOrgConfig(), ...groups.map((id) => getGroupConfig(id))]);
  return { org, groups: groups.map((id, i) => ({ id, config: groupConfigs[i] ?? null })) };
}

/**
 * The site's GA4 id and where it comes from: the site's own `tracking.ga4`,
 * else the org → groups chain via `inheritedTracking` (the resolver the Sites
 * table uses; later groups win, as in seed-kv). Config overrides
 * (`overrides/config`) are not part of that resolver, so they aren't counted.
 */
async function resolveGa4(
  config: Record<string, unknown> | null,
  inheritance?: Inheritance,
): Promise<{ value: string; from: string } | null> {
  const tracking = config?.tracking;
  const own = tracking && typeof tracking === "object" ? (tracking as Record<string, unknown>).ga4 : undefined;
  if (typeof own === "string" && own.trim()) return { value: own.trim(), from: "site" };
  return inheritedTracking(inheritance ?? (await loadInheritance(config)), "ga4");
}

function gridTopicsOf(config: Record<string, unknown> | null): Array<{ label?: string; slug?: string }> {
  const grid = config?.grid;
  const topics = grid && typeof grid === "object" ? (grid as { topics?: unknown }).topics : undefined;
  return Array.isArray(topics) ? (topics as Array<{ label?: string; slug?: string }>) : [];
}

/**
 * The Grid's first topic-pill slug. `grid.topics` merges as "last non-empty
 * wins" over org → groups → site (site-worker scripts/lib/resolve-grid.ts);
 * slugs as the worker derives them (`resolveTopicSlugs`, the dashboard mirror
 * of lib/grid/normalize.ts). Config overrides aren't counted.
 */
function firstGridTopicSlug(config: Record<string, unknown> | null, inheritance: Inheritance): string | null {
  const layers = [inheritance.org, ...inheritance.groups.map((g) => g.config), config];
  let topics: Array<{ label?: string; slug?: string }> = [];
  for (const layer of layers) {
    const t = gridTopicsOf(layer);
    if (t.length > 0) topics = t;
  }
  return resolveTopicSlugs(topics)[0]?.slug ?? null;
}

async function comparePending(entry: DashboardSiteEntry): Promise<PendingSummary> {
  const branch = requireStagingBranch(entry);
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new UserError(NO_GITHUB);
  try {
    return await comparePendingForSite(new Octokit({ auth: token }), entry.domain, branch);
  } catch (err) {
    console.error("[mcp] staging compare failed:", entry.domain, err instanceof Error ? err.message : err);
    throw new UserError(COMPARE_FAILED);
  }
}

// ---------------------------------------------------------------------------
// pending_changes
// ---------------------------------------------------------------------------

const pendingChanges = defineTool({
  name: "pending_changes",
  description:
    "List the files changed on a site's staging branch that aren't on the live site yet. publish_live applies them.",
  minRole: "viewer",
  perMinute: 60,
  input: { site: z.string().describe(SITE_HELP) },
  run: async ({ site }) => {
    const summary = await comparePending(await findSite(site));
    return {
      has_changes: summary.files.length > 0,
      files: summary.files.map((f) => ({ path: f.filename, status: f.status })),
      ...(summary.truncated ? { truncated: true } : {}),
    };
  },
});

// ---------------------------------------------------------------------------
// publish_live
// ---------------------------------------------------------------------------

const CHECK_NAMES = ["topics", "ga4", "ready_group"] as const;
type CheckName = (typeof CHECK_NAMES)[number];

export interface GoLiveCheck {
  name: CheckName;
  ok: boolean;
  detail: string;
  /** How to fix it; only on a failed check. */
  fix?: string;
  /** Failed, but the caller named it in `override_checks`. */
  overridden?: boolean;
  /** Set when the check couldn't be evaluated (advisory path only). */
  note?: string;
}

export type PublishAction = "go_live" | "publish";

interface PublishJobInput {
  site: string;
  action: PublishAction;
}

/** The first go-live's site bar: topics, GA4 and the ready group. Shared with launch_site. */
export async function runGoLiveChecks(entry: DashboardSiteEntry): Promise<GoLiveCheck[]> {
  const [coverage, config] = await Promise.all([
    computeTopicCoverage(entry, MIN_PER_TOPIC, "staging"),
    siteConfigOf(entry),
  ]);

  const short = coverage.topics.filter((t) => t.count < MIN_PER_TOPIC);
  const topics: GoLiveCheck =
    coverage.topics.length === 0
      ? {
          name: "topics",
          ok: false,
          detail: "The site has no menu topics",
          fix: "Add 4-5 menu topics to the site's brief",
        }
      : short.length > 0
        ? {
            name: "topics",
            ok: false,
            detail: `Below ${MIN_PER_TOPIC} articles on staging: ${short.map((t) => `${t.topic} (${t.count})`).join(", ")}`,
            fix: "Run fill_topics, then generate_dedicated_article for any topic still short",
          }
        : { name: "topics", ok: true, detail: `Every menu topic has at least ${MIN_PER_TOPIC} articles` };

  const ga = await resolveGa4(config);
  const ga4: GoLiveCheck = ga
    ? { name: "ga4", ok: true, detail: `GA4 ${ga.value} (from ${ga.from})` }
    : {
        name: "ga4",
        ok: false,
        detail: "No GA4 id on the site or its groups",
        fix: "Create a GA4 property and set its G- id on the site (tracking.ga4)",
      };

  const groups = groupsOf(config);
  const ready: GoLiveCheck = groups.includes(READY_GROUP)
    ? { name: "ready_group", ok: true, detail: `In the ${READY_GROUP} group` }
    : {
        name: "ready_group",
        ok: false,
        detail: `Not in the ${READY_GROUP} group (groups: ${groups.join(", ") || "none"})`,
        fix: `Add the ${READY_GROUP} group to the site`,
      };

  return [topics, ga4, ready];
}

const COULD_NOT_EVALUATE = "couldn't evaluate";

/**
 * The checks as information only (publish path): an error while evaluating
 * them must never fail the call, so it becomes a failed entry per check.
 */
async function advisoryChecks(entry: DashboardSiteEntry): Promise<GoLiveCheck[]> {
  try {
    return await runGoLiveChecks(entry);
  } catch (err) {
    console.warn("[mcp] publish_live advisory checks failed:", entry.domain, err instanceof Error ? err.message : err);
    return CHECK_NAMES.map((name) => ({ name, ok: false, detail: COULD_NOT_EVALUATE, note: COULD_NOT_EVALUATE }));
  }
}

/** Why a site may not go live: one line per failed check, then `next` (default: publish_live's override hint). */
export function refusal(domain: string, failed: GoLiveCheck[], next?: string): string {
  const lines = failed.map((c) => `- ${c.name}: ${c.detail}. Fix: ${c.fix ?? "see the site's settings"}.`);
  const names = failed.map((c) => `"${c.name}"`).join(", ");
  return [
    `${domain} isn't ready to go live:`,
    ...lines,
    next ?? `To go ahead anyway, call again with override_checks: [${names}] (the override is recorded).`,
  ].join("\n");
}

const PUBLISH_KIND = "publish_live";
/** One publish per site at a time, across replicas. Well above a publish's worst case. */
const PUBLISH_LOCK_TTL_MS = 10 * 60_000;
const PUBLISH_LOCK_WAIT_MS = 60_000;

function publishBusy(site: string): string {
  return `Another publish of ${site} is running; resume this job in a minute with resume_job.`;
}

/**
 * The body of a `publish` step, under the `publish:<site>` lock (publish_live's
 * job, and launch_site's `go_live` step). Both cores are safe to re-run on
 * resume: going Ready again only rewrites the same status, and publishing with
 * nothing pending copies an identical tree.
 */
export async function publishUnderLock(site: string, action: PublishAction): Promise<Record<string, unknown>> {
  try {
    return await withLock(
      `publish:${site}`,
      PUBLISH_LOCK_TTL_MS,
      async (): Promise<Record<string, unknown>> => {
        if (action === "go_live") return goLiveCore(site);
        await publishStagingToProductionCore(site);
        return { applied: true };
      },
      { waitMs: PUBLISH_LOCK_WAIT_MS },
    );
  } catch (err) {
    if (err instanceof UserError && err.message === LOCK_BUSY_MESSAGE) throw new UserError(publishBusy(site));
    throw err;
  }
}

async function runPublishJob(job: JobHandle<PublishJobInput>): Promise<Record<string, unknown>> {
  const { site, action } = job.input;
  const outcome = await job.step("publish", () => publishUnderLock(site, action));
  return { site, action, ...outcome };
}

// Registered at load so resume_job can find the runner after a restart.
registerJobKind(PUBLISH_KIND, runPublishJob);

const publishLive = defineTool({
  name: "publish_live",
  description:
    "Take a site live for the first time (checked: topics, GA4, ready group) or apply its staging changes to the live site (the same checks, as information only). Call without confirm_token for a dry run, then again with the token it returns; the publish runs as a job to poll with get_job.",
  minRole: "editor",
  perMinute: 10,
  destructive: true,
  input: {
    site: z.string().describe(SITE_HELP),
    confirm_token: z.string().min(1).max(200).optional(),
    override_checks: z
      .array(z.enum(CHECK_NAMES))
      .max(CHECK_NAMES.length)
      .optional()
      .describe("First go-live only: go ahead although these checks fail; recorded in the audit log"),
  },
  run: async ({ site, confirm_token, override_checks }, ctx) => {
    const entry = await findSite(site);
    requireStagingBranch(entry);
    const overrides = [...new Set(override_checks ?? [])].sort();

    // The site bar gates the FIRST go-live only (Staging → goLiveCore). A site
    // already Ready/Live has usually moved on to other groups, so for it the
    // checks are information only and never refuse.
    const action: PublishAction = entry.status === "Staging" ? "go_live" : "publish";
    let checks: GoLiveCheck[] = [];
    if (action === "go_live") {
      // Gating: evaluated on both calls, so a site that fell short since the dry run is refused.
      checks = (await runGoLiveChecks(entry)).map((c) =>
        !c.ok && overrides.includes(c.name) ? { ...c, overridden: true } : c,
      );
      const failed = checks.filter((c) => !c.ok && !c.overridden);
      if (failed.length > 0) throw new UserError(refusal(entry.domain, failed));
    } else if (confirm_token === undefined) {
      // Advisory: shown in the dry run only, never re-evaluated at confirm time.
      checks = await advisoryChecks(entry);
    }
    // The token covers exactly this object, both times: another site, other
    // overrides or a status change since the dry run don't match.
    const key = { site: entry.domain, action, override_checks: overrides };

    if (confirm_token === undefined) {
      let will: string;
      if (action === "go_live") {
        // goLiveCore sets Live when a custom domain is already attached, else Ready.
        will = `Make ${entry.domain} ${entry.custom_domain ? "Live" : "Ready"}`;
      } else {
        const pending = await comparePending(entry);
        if (pending.files.length === 0) {
          throw new UserError(`${entry.domain} has no staging changes to apply to the live site`);
        }
        will = `Apply ${pending.files.length} staging changes to the live site`;
      }
      const token = await createConfirm(ctx.email, PUBLISH_KIND, key);
      return {
        dry_run: true,
        will,
        checks,
        ...(action === "publish"
          ? { checks_note: "Information only: the site is already published, so these checks don't block applying changes." }
          : {}),
        confirm_token: token,
      };
    }

    if (!(await useConfirm(confirm_token, ctx.email, PUBLISH_KIND, key))) {
      throw new UserError(CONFIRM_FAILED);
    }
    // Many Git and KV calls: longer than the ~60 s gateway allows, so run it as a job.
    const input: PublishJobInput = { site: entry.domain, action };
    const { job_id } = await startJob(PUBLISH_KIND, input, ctx, runPublishJob);
    return { job_id, note: "Publishing has started. Poll get_job with this job_id until it is done." };
  },
});

// ---------------------------------------------------------------------------
// verify_live
// ---------------------------------------------------------------------------

function articleDate(a: { publishDate?: string; publish_date?: string }): string {
  return a.publishDate ?? a.publish_date ?? "";
}

/** verify_live's checks for a site entry with a custom domain. Shared with launch_site. */
export async function verifyLiveEntry(entry: DashboardSiteEntry): Promise<LiveVerifyResult> {
  if (!entry.custom_domain) {
    throw new UserError(`${entry.domain} has no custom domain yet, so there's no live site to check`);
  }
  const config = await siteConfigOf(entry);
  const inheritance = await loadInheritance(config);
  const ga4 = (await resolveGa4(config, inheritance))?.value ?? null;
  if (isGridSiteConfig(config)) {
    // Grid sites show other sites' stories; live-verify picks one from the Grid's pool.
    return verifyLiveSite({
      template: "grid",
      customDomain: entry.custom_domain,
      ga4,
      topicSlug: firstGridTopicSlug(config, inheritance),
    });
  }
  const articles = await loadArticles(entry, "live");
  const newest = articles
    .filter((a) => a.status === "published")
    .sort((a, b) => articleDate(b).localeCompare(articleDate(a)))[0];
  return verifyLiveSite({
    template: "modern",
    customDomain: entry.custom_domain,
    ga4,
    articleSlug: newest?.slug ?? null,
    topic: topicsOf(config)[0] ?? null,
  });
}

const verifyLive = defineTool({
  name: "verify_live",
  description:
    "Check a live site on its custom domain: the homepage, the newest article, the first topic's page and that the analytics island carries its GA4 id, plus whether www.<domain> and en.<domain> load (`hostnames`, not counted in all_ok); each fetch gives up after 10 seconds.",
  minRole: "viewer",
  perMinute: 60,
  input: { site: z.string().describe(SITE_HELP) },
  run: async ({ site }) => verifyLiveEntry(await findSite(site)),
});

export const GOLIVE_TOOLS: readonly ToolRegistrar[] = [pendingChanges, publishLive, verifyLive];
