import { z } from "zod";
import { Octokit } from "@octokit/rest";
import { articleBelongsToTopic, topicSlug } from "@/lib/topic-match";
import { getDashboardIndex } from "@/lib/db/dashboard-index";
import { getSiteConfig, listSiteConfigEntries } from "@/lib/db/site-configs";
import { getArticlesMeta, type ArticleMeta } from "@/lib/db/articles";
import {
  loadAllSiteChecks,
  loadAllSiteStats,
  loadJob,
  loadQueueJobs,
  loadSiteChecks,
  loadSiteCosts,
  loadSiteStats,
  PipelineReadError,
} from "@/lib/pipeline-reads";
import { comparePendingForSite } from "@/lib/pending-scan";
import { isPublishEligible } from "@/lib/pending-changes";
import type { DashboardSiteEntry } from "@/types/dashboard";
import { defineTool, UserError, type ToolRegistrar } from "../define-tool";
import { listAudit } from "../audit";
import { getMcpJob } from "../jobs";
import { findSite, resolveSiteId } from "../site-id";

const SITE_HELP = "Site slug or domain, e.g. wagnotes or wagnotes.com";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function asStrings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
}

/** Group ids of a site config: `groups`, plus the legacy single `group`. */
export function groupsOf(config: Record<string, unknown> | null): string[] {
  if (!config) return [];
  const groups = asStrings(config.groups);
  const legacy = typeof config.group === "string" && config.group ? [config.group] : [];
  return [...new Set([...groups, ...legacy])];
}

/**
 * A site's menu topics (display names). Same precedence as seed-kv
 * (packages/site-worker/scripts/seed-kv.ts): a non-empty `brief.topics` wins;
 * only when it is empty are they derived from `brief.topics_v2[].name`.
 */
export function topicsOf(config: Record<string, unknown> | null): string[] {
  const brief = asRecord(config?.brief);
  const legacy = asStrings(brief.topics);
  if (legacy.length > 0) return legacy;
  return Array.isArray(brief.topics_v2)
    ? brief.topics_v2
        .map((t) => asRecord(t).name)
        .filter((n): n is string => typeof n === "string" && n.trim() !== "")
    : [];
}

/**
 * Which articles the site shows. Copied from
 * packages/site-worker/src/utils/article-status.ts (that file reads
 * import.meta.env, so the dashboard can't import it): production shows only
 * "published"; staging also shows "review".
 */
function isVisibleOn(status: string | undefined, branch: "live" | "staging"): boolean {
  return status === "published" || (branch === "staging" && status === "review");
}

/** Turn a pipeline failure into a message the person can read. */
async function pipelineCall<T>(work: Promise<T>, notFound: string): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof PipelineReadError) {
      throw new UserError(err.status === 404 ? notFound : "The content pipeline isn't reachable right now");
    }
    throw err;
  }
}

function articleDate(a: ArticleMeta): string | null {
  return a.publishDate ?? a.publish_date ?? null;
}

/** "live" is the main branch; "staging" is the site's staging branch. */
function branchFor(entry: DashboardSiteEntry, branch: "live" | "staging"): string {
  return branch === "live" ? "main" : (entry.staging_branch ?? `staging/${entry.domain}`);
}

/**
 * Article records for a site. Production keeps article records only for the
 * staging branch (what the dashboard shows; Apply to Live copies it to main),
 * so "live" falls back to the staging records when main has none. Callers
 * apply `isVisibleOn(status, "live")`, which keeps only published articles —
 * the same set the live site serves.
 */
export async function loadArticles(
  entry: DashboardSiteEntry,
  branch: "live" | "staging",
): Promise<ArticleMeta[]> {
  const primary = await getArticlesMeta(entry.domain, branchFor(entry, branch));
  if (branch !== "live" || primary.length > 0) return primary;
  return getArticlesMeta(entry.domain, branchFor(entry, "staging"));
}

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "at", "by", "from", "as",
  "is", "are", "was", "were", "be", "it", "its", "this", "that", "these", "those",
  "do", "does", "did", "so", "why", "how", "what", "when", "your", "you", "we", "our", "my",
]);

/** Lowercase, drop punctuation and stop-words. */
export function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w !== "" && !STOP_WORDS.has(w)),
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Groups of slugs whose normalized titles have Jaccard similarity >= `threshold`. Singletons are dropped. */
export function findRepeats(items: Array<{ slug: string; title: string }>, threshold = 0.6): string[][] {
  const tokens = items.map((i) => titleTokens(i.title));
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (jaccard(tokens[i]!, tokens[j]!) >= threshold) parent[find(j)] = find(i);
    }
  }
  const groups = new Map<number, string[]>();
  items.forEach((item, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), item.slug]);
  });
  return [...groups.values()].filter((g) => g.length > 1);
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const listSites = defineTool({
  name: "list_sites",
  description:
    "List the sites in the network with status, vertical and groups. Filter by status, group, or text in the domain.",
  minRole: "viewer",
  perMinute: 60,
  input: {
    status: z.string().optional().describe("Staging, Ready or Live"),
    group: z.string().optional().describe("Only sites in this group id"),
    text: z.string().optional().describe("Only sites whose slug or domain contains this text"),
  },
  run: async ({ status, group, text }) => {
    const [index, configs] = await Promise.all([getDashboardIndex(), listSiteConfigEntries()]);
    const groupsBySite = new Map(configs.map((c) => [c.siteId, groupsOf(c.config)]));
    const needle = text?.trim().toLowerCase();
    return index.sites
      .map((s) => ({
        site: s.domain,
        domain: s.domain,
        status: s.status,
        vertical: s.vertical,
        groups: groupsBySite.get(s.domain) ?? [],
        custom_domain: s.custom_domain,
      }))
      .filter((s) => !status || s.status.toLowerCase() === status.trim().toLowerCase())
      .filter((s) => !group || s.groups.includes(group))
      .filter(
        (s) =>
          !needle ||
          s.site.toLowerCase().includes(needle) ||
          (s.custom_domain ?? "").toLowerCase().includes(needle),
      );
  },
});

async function hasPendingChanges(entry: DashboardSiteEntry): Promise<boolean> {
  const token = process.env.GITHUB_TOKEN;
  if (!token || !isPublishEligible(entry)) return false;
  try {
    const summary = await comparePendingForSite(new Octokit({ auth: token }), entry.domain, entry.staging_branch!);
    return summary.files.length > 0;
  } catch (err) {
    // Best effort: a failed GitHub compare must not fail the whole call.
    console.warn("[mcp] get_site pending check failed:", entry.domain, err instanceof Error ? err.message : err);
    return false;
  }
}

const getSite = defineTool({
  name: "get_site",
  description:
    "Get one site's status, groups, topics, publishing schedule and whether it has unpublished staging changes.",
  minRole: "viewer",
  perMinute: 60,
  input: { site: z.string().describe(SITE_HELP) },
  run: async ({ site }) => {
    const entry = await findSite(site);
    const [config, pending] = await Promise.all([
      getSiteConfig(entry.domain, entry.staging_branch ?? undefined),
      hasPendingChanges(entry),
    ]);
    const brief = asRecord(config?.brief);
    const schedule = asRecord(brief.schedule);
    const days = asStrings(schedule.preferred_days);
    const perDay =
      typeof schedule.articles_per_day === "number"
        ? schedule.articles_per_day
        : typeof schedule.articles_per_week === "number" && days.length > 0
          ? Math.ceil(schedule.articles_per_week / days.length)
          : null;
    const ga4 = asRecord(config?.tracking).ga4;
    // Only these keys: never spread the config (it holds script vars and other secrets).
    return {
      site: entry.domain,
      domain: entry.domain,
      status: entry.status,
      vertical: entry.vertical,
      groups: groupsOf(config),
      ga4: typeof ga4 === "string" && ga4 ? ga4 : null,
      topics: topicsOf(config),
      schedule: { preferred_days: days, articles_per_day: perDay },
      custom_domain: entry.custom_domain,
      pending_changes: pending,
    };
  },
});

export interface TopicCoverage {
  /** Visible articles on the branch. */
  total: number;
  topics: Array<{ topic: string; count: number; ok: boolean }>;
  /** Visible articles that match no menu topic. */
  untagged: number;
  /** Articles the branch doesn't show (drafts etc.). */
  hidden: number;
}

/** Visible articles per menu topic. Shared by `topic_coverage` and `fill_topics`. */
export async function computeTopicCoverage(
  entry: DashboardSiteEntry,
  minPerTopic: number,
  branch: "live" | "staging",
): Promise<TopicCoverage> {
  const [config, articles] = await Promise.all([
    getSiteConfig(entry.domain, entry.staging_branch ?? undefined),
    loadArticles(entry, branch),
  ]);
  const names = topicsOf(config);
  const visible = articles.filter((a) => isVisibleOn(a.status, branch));
  const shaped = visible.map((a) => ({ topics: a.topics, tags: a.tags ?? [] }));
  const topics = names.map((name) => {
    const slug = topicSlug(name);
    const count = shaped.filter((a) => articleBelongsToTopic(a, slug, name)).length;
    return { topic: name, count, ok: count >= minPerTopic };
  });
  const untagged = shaped.filter(
    (a) => !names.some((name) => articleBelongsToTopic(a, topicSlug(name), name)),
  ).length;
  return { total: visible.length, topics, untagged, hidden: articles.length - visible.length };
}

const topicCoverage = defineTool({
  name: "topic_coverage",
  description:
    "Count the visible articles per menu topic for a site and flag topics below the minimum. Drafts and other hidden articles are counted separately.",
  minRole: "viewer",
  perMinute: 60,
  input: {
    site: z.string().describe(SITE_HELP),
    min_per_topic: z.number().int().min(0).max(1000).default(3),
    branch: z.enum(["live", "staging"]).default("live").describe("live = published site, staging = staging branch"),
  },
  run: async ({ site, min_per_topic, branch }) => computeTopicCoverage(await findSite(site), min_per_topic, branch),
});

const listArticles = defineTool({
  name: "list_articles",
  description:
    "List a site's newest articles with their topics, date and status. Repeats lists groups of near-identical titles across the whole branch.",
  minRole: "viewer",
  perMinute: 60,
  input: {
    site: z.string().describe(SITE_HELP),
    branch: z.enum(["live", "staging"]).default("live"),
    limit: z.number().int().min(1).max(500).default(100),
  },
  run: async ({ site, branch, limit }) => {
    const entry = await findSite(site);
    const raw = await loadArticles(entry, branch);
    const metas = branch === "live" ? raw.filter((a) => isVisibleOn(a.status, "live")) : raw;
    const all = metas.map((a) => ({
        slug: a.slug,
        title: a.title ?? a.slug,
        topics: a.topics ?? [],
        date: articleDate(a),
        status: a.status ?? "draft",
      }));
    const rows = [...all]
      .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
      .slice(0, limit);
    // Repeats look at every title on the branch, not just the returned page.
    return { articles: rows, repeats: findRepeats(all) };
  },
});

const DAY_MS = 24 * 60 * 60 * 1000;

interface JobRow {
  id?: string;
  type?: string;
  status?: string;
  domain?: string;
  count?: number;
  topic?: string;
  finishedOn?: number;
}

const queueStatus = defineTool({
  name: "queue_status",
  description:
    "Show article generation jobs that are waiting, running, or finished in the last 24 hours. Optionally limited to one site.",
  minRole: "viewer",
  perMinute: 60,
  input: { site: z.string().optional().describe(SITE_HELP) },
  run: async ({ site }) => {
    const domain = site ? await resolveSiteId(site) : undefined;
    // /jobs returns the newest 200 jobs overall, so the per-site view can miss older jobs.
    const data = await loadQueueJobs("waiting,active,completed", 200);
    if (data.unavailable === true) {
      throw new UserError("The job queue isn't available right now");
    }
    const jobs = (Array.isArray(data.jobs) ? data.jobs : []) as JobRow[];
    const mine = jobs.filter((j) => j.type === "generate" && (!domain || j.domain === domain));
    const row = (j: JobRow): { jobId: string | null; site: string; count: number | null; topic: string | null } => ({
      jobId: j.id ?? null,
      site: j.domain ?? "unknown",
      count: j.count ?? null,
      topic: j.topic ?? null,
    });
    const cutoff = Date.now() - DAY_MS;
    return {
      waiting: mine.filter((j) => j.status === "waiting").map(row),
      active: mine.filter((j) => j.status === "active").map(row),
      completed_last_24h: mine
        .filter((j) => j.status === "completed" && (j.finishedOn ?? 0) >= cutoff)
        .map(row),
    };
  },
});

const siteChecks = defineTool({
  name: "site_checks",
  description: "Health checks (uptime, SSL, sync, tracking) for one site, or for all sites when none is given.",
  minRole: "viewer",
  perMinute: 60,
  input: { site: z.string().optional().describe(SITE_HELP) },
  run: async ({ site }) => {
    if (site) {
      const domain = await resolveSiteId(site);
      const merged = await loadSiteChecks(domain);
      if (!merged) throw new UserError(`No site called ${site.trim()}`);
      return merged;
    }
    return pipelineCall(loadAllSiteChecks(), "Site checks are unavailable right now");
  },
});

const ALL_STATS_TTL_MS = 5 * 60 * 1000;
let allStatsCache: { at: number; value: Record<string, unknown> } | null = null;

/** Test hook: forget the cached all-sites stats. */
export function resetSiteStatsCacheForTests(): void {
  allStatsCache = null;
}

const siteStats = defineTool({
  name: "site_stats",
  description:
    "Publishing stats and generation costs for one site, or for all sites when none is given. The all-sites view is cached for 5 minutes.",
  minRole: "viewer",
  perMinute: 60,
  input: { site: z.string().optional().describe(SITE_HELP) },
  run: async ({ site }) => {
    const domain = site ? await resolveSiteId(site) : undefined;
    if (domain) {
      // Costs are secondary: a failed costs call doesn't hide the stats.
      const costs = loadSiteCosts(domain).catch((): null => null);
      const stats = await pipelineCall(loadSiteStats(domain), `No stats for ${domain} yet`);
      return { site: stats, costs: await costs };
    }
    // The all-sites load reads every site's brief from GitHub, so keep it for 5 minutes.
    const now = Date.now();
    if (allStatsCache && now - allStatsCache.at < ALL_STATS_TTL_MS) return allStatsCache.value;
    const costs = loadSiteCosts().catch((): null => null);
    const { sites } = await loadAllSiteStats();
    const value = { sites, costs: await costs, cached_at: new Date(now).toISOString() };
    allStatsCache = { at: now, value };
    return value;
  },
});

const getJob = defineTool({
  name: "get_job",
  description:
    "Check one job by its id: an article generation job (state, progress, result or failure reason), or an MCP job (mcpjob_…: status, steps, result, or the summary and confirm_token it is waiting on).",
  minRole: "viewer",
  perMinute: 60,
  input: { job_id: z.string().min(1).max(200) },
  run: async ({ job_id }, ctx) => {
    if (job_id.startsWith("mcpjob_")) return getMcpJob(job_id, ctx);
    const { httpStatus, body } = await loadJob(job_id);
    if (httpStatus === 404) throw new UserError(`No job called ${job_id}`);
    if (httpStatus >= 500) throw new UserError("The content pipeline isn't reachable right now");
    return {
      state: body.status ?? null,
      progress: body.progress ?? null,
      ...(body.result !== undefined ? { result: body.result } : {}),
      ...(body.error !== undefined ? { failedReason: body.error } : {}),
    };
  },
});

const recentActivity = defineTool({
  name: "recent_activity",
  description:
    "Show recent MCP tool calls. Admins can look at anyone; everyone else sees only their own.",
  minRole: "viewer",
  perMinute: 60,
  input: {
    email: z.string().optional().describe("Admins only: whose calls to show"),
    limit: z.number().int().default(50),
  },
  run: async ({ email, limit }, ctx) => {
    // Mongo's limit(0) means unlimited, so clamp to 1..500.
    const clamped = Math.min(500, Math.max(1, Math.trunc(limit)));
    const who = ctx.role === "admin" ? email?.trim().toLowerCase() || undefined : ctx.email;
    return listAudit({ ...(who ? { email: who } : {}), limit: clamped });
  },
});

export const READ_TOOLS: readonly ToolRegistrar[] = [
  listSites,
  getSite,
  topicCoverage,
  listArticles,
  queueStatus,
  siteChecks,
  siteStats,
  getJob,
  recentActivity,
];
