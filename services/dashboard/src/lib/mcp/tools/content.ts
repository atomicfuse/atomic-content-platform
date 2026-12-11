import { z } from "zod";
import { topicSlug } from "@/lib/topic-match";
import { revalidatePath } from "next/cache";
import { getSiteConfig } from "@/lib/db/site-configs";
import { getArticleMeta } from "@/lib/db/articles";
import { gridGenerationGuard } from "@/lib/grid-guard";
import { redisUrl } from "@/lib/infra-env";
import { getGenerateQueue, isRedisReachable } from "@/lib/queue";
import { getAgentUrl } from "@/lib/pipeline-reads";
import { deleteArticleFromStagingCore } from "@/lib/site-actions";
import type { DashboardSiteEntry } from "@/types/dashboard";
import { defineTool, UserError, type McpCtx, type ToolRegistrar } from "../define-tool";
import { findSite } from "../site-id";
import { CONFIRM_FAILED, createConfirm, useConfirm } from "../confirm";
import { computeTopicCoverage, topicsOf, type TopicCoverage } from "./read";

const SITE_HELP = "Site slug or domain, e.g. wagnotes or wagnotes.com";
const QUEUE_DOWN = "The generation queue is down, try again later";
const QUEUE_UNREACHABLE =
  "The generation queue isn't reachable from here. In local dev the dashboard's Redis isn't the pipeline's; try again in production or set REDIS_URL=redis://localhost:6379.";

/** Spending cap per site, whatever allow_duplicate says. */
const MAX_OPEN_JOBS = 2;
const MAX_OPEN_ARTICLES = 40;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Grid sites never generate articles: turn the guard's 409 into a tool error. */
async function assertNotGrid(domain: string): Promise<void> {
  const blocked = await gridGenerationGuard(domain);
  if (!blocked) return;
  const body = (await blocked.json().catch(() => ({}))) as { error?: unknown };
  throw new UserError(typeof body.error === "string" ? body.error : "This site can't generate articles");
}

/**
 * Same job data as POST /api/agent/generate. `triggeredBy` stays "manual" so the
 * pipeline's stats and costs count it as a dashboard run; `requestedBy` records
 * who asked (the worker ignores it).
 */
interface GenerateJobData {
  siteDomain: string;
  count: number;
  branch: string;
  triggeredBy: "manual";
  requestedBy: string;
  bypassSchedule: true;
  topicName?: string;
}

function jobData(domain: string, count: number, ctx: McpCtx, topic?: string): GenerateJobData {
  return {
    siteDomain: domain,
    count,
    branch: `staging/${domain}`,
    triggeredBy: "manual",
    requestedBy: `mcp:${ctx.email}`,
    bypassSchedule: true,
    ...(topic ? { topicName: topic } : {}),
  };
}

const NO_TOPIC_SOURCES_NOTE = "This site has no per-topic sources; use generate_dedicated_article to fill topics.";

/**
 * The per-topic source names (`brief.topics_v2[].name`). The worker matches a
 * job's `topicName` only against these, not against the menu list (`topicsOf`).
 * Empty on legacy sites.
 */
function topicsV2Of(config: Record<string, unknown> | null): string[] {
  const brief = config?.brief;
  const list = brief && typeof brief === "object" ? (brief as { topics_v2?: unknown }).topics_v2 : undefined;
  if (!Array.isArray(list)) return [];
  return list
    .map((t) => (t && typeof t === "object" ? (t as { name?: unknown }).name : undefined))
    .filter((n): n is string => typeof n === "string" && n.trim() !== "");
}

/** The topics_v2 name for `name`: exact, then case-insensitive, then by topicSlug. */
function matchTopicV2(name: string, v2: string[]): string | undefined {
  const lower = name.trim().toLowerCase();
  const slug = topicSlug(name.trim());
  return (
    v2.find((n) => n === name) ??
    v2.find((n) => n.trim().toLowerCase() === lower) ??
    v2.find((n) => topicSlug(n.trim()) === slug)
  );
}

/**
 * The queue, after checking Redis answers. ioredis buffers commands while
 * Redis is down, so an unchecked add "succeeds" and the job is lost.
 */
async function liveQueue(): Promise<ReturnType<typeof getGenerateQueue>> {
  if (!redisUrl() || !(await isRedisReachable())) throw new UserError(QUEUE_DOWN);
  return getGenerateQueue();
}

/**
 * Runs one queue command. Redis can answer PING yet refuse BullMQ's commands
 * (grid dev's shared Redis rejects INFO with NOPERM): log the real error and
 * give the caller a plain one.
 */
async function queueCall<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[mcp] generation queue ${what} failed:`, err);
    throw new UserError(QUEUE_UNREACHABLE);
  }
}

export interface QueuedJobRef {
  job_id: string | null;
  count: number | null;
  topic: string | null;
}

/** Jobs for this site that are waiting, delayed or running now. */
async function openJobsFor(
  queue: ReturnType<typeof getGenerateQueue>,
  domain: string,
): Promise<QueuedJobRef[]> {
  const jobs = await queueCall("getJobs", () => queue.getJobs(["waiting", "active", "delayed"]));
  return jobs
    .filter((j) => (j.data as { siteDomain?: unknown } | undefined)?.siteDomain === domain)
    .map((j) => {
      const data = j.data as { count?: unknown; topicName?: unknown };
      return {
        job_id: j.id ?? null,
        count: typeof data.count === "number" ? data.count : null,
        topic: typeof data.topicName === "string" ? data.topicName : null,
      };
    });
}

function busyReason(domain: string): string {
  return `A job for ${domain} is already waiting/active`;
}

function assertJobSlot(domain: string, open: QueuedJobRef[]): void {
  if (open.length >= MAX_OPEN_JOBS) {
    throw new UserError(
      `${domain} already has ${open.length} generation jobs waiting or running (the limit is ${MAX_OPEN_JOBS}). Wait for them to finish.`,
    );
  }
}

/**
 * The spending cap: refuse when the site already has MAX_OPEN_JOBS open jobs,
 * or when the articles asked for across its open jobs plus `requested` would
 * pass MAX_OPEN_ARTICLES. A job with no readable count counts as a job only.
 */
function assertUnderSpendingCap(domain: string, open: QueuedJobRef[], requested: number): void {
  assertJobSlot(domain, open);
  const openArticles = open.reduce((n, j) => n + (j.count ?? 0), 0);
  if (openArticles + requested > MAX_OPEN_ARTICLES) {
    throw new UserError(
      `That would put ${openArticles + requested} articles in the queue for ${domain} (${openArticles} already queued); the limit is ${MAX_OPEN_ARTICLES} at a time.`,
    );
  }
}

/** queue.add behind queueCall. */
async function addJob(
  queue: ReturnType<typeof getGenerateQueue>,
  data: GenerateJobData,
): Promise<{ id?: string }> {
  return queueCall("add", () => queue.add("generate", data));
}

// ---------------------------------------------------------------------------
// generate_articles
// ---------------------------------------------------------------------------

const generateArticles = defineTool({
  name: "generate_articles",
  description:
    "Queue articles for a site from the content aggregator, optionally for one topic, and return the job id without waiting. It won't queue a second job while one for the site is waiting or running unless allow_duplicate is true, and never past 2 open jobs or 40 queued articles per site.",
  minRole: "editor",
  perMinute: 10,
  input: {
    site: z.string().describe(SITE_HELP),
    count: z.number().int().min(1).max(20),
    topic: z.string().trim().min(1).max(100).optional().describe("One of the site's per-topic sources; omit to spread across topics"),
    allow_duplicate: z.boolean().default(false),
  },
  run: async ({ site, count, topic, allow_duplicate }, ctx) => {
    const entry = await findSite(site);
    const domain = entry.domain;
    await assertNotGrid(domain);
    let topicName: string | undefined;
    if (topic) {
      const v2 = topicsV2Of(await getSiteConfig(domain, entry.staging_branch ?? undefined));
      if (v2.length === 0) {
        throw new UserError(
          "This site has no per-topic sources, so a topic can't be targeted. Leave topic out, or use generate_dedicated_article.",
        );
      }
      topicName = matchTopicV2(topic, v2);
      if (!topicName) {
        throw new UserError(`${domain} has no topic called ${topic}. Its topics: ${v2.join(", ")}`);
      }
    }
    const queue = await liveQueue();
    const jobs = await openJobsFor(queue, domain);
    assertUnderSpendingCap(domain, jobs, count);
    if (!allow_duplicate && jobs.length > 0) return { queued: false, reason: busyReason(domain), jobs };
    // Never waitUntilFinished: generation takes minutes, the request has 40 s.
    const job = await addJob(queue, jobData(domain, count, ctx, topicName));
    return { queued: true, job_id: job.id ?? null };
  },
});

// ---------------------------------------------------------------------------
// generate_dedicated_article
// ---------------------------------------------------------------------------

const DEDICATED_SPACING_MS = 45_000;
/**
 * Under the 40 s tool timeout (define-tool.ts). The pipeline's
 * /content-generate-dedicated handler doesn't watch for the caller hanging up,
 * so it finishes and commits the article after this fetch gives up.
 */
const DEDICATED_FETCH_TIMEOUT_MS = 35_000;
const PENDING = { created: "pending", note: "Still writing; check list_articles in a few minutes" } as const;

/** Last dedicated-article start per site. In memory, so per process (per instance). */
const lastDedicatedAt = new Map<string, number>();

/** Test hook: forget the per-site spacing. */
export function resetDedicatedSpacingForTests(): void {
  lastDedicatedAt.clear();
}

/** The site's own spelling of `topic` (case-insensitive match), or a UserError listing the topics. */
async function canonicalTopic(domain: string, stagingBranch: string | null, topic: string): Promise<string> {
  const names = topicsOf(await getSiteConfig(domain, stagingBranch ?? undefined));
  const want = topic.trim().toLowerCase();
  const hit = names.find((n) => n.trim().toLowerCase() === want);
  if (!hit) {
    throw new UserError(
      `${domain} has no topic called ${topic.trim()}. Its topics: ${names.join(", ") || "none"}`,
    );
  }
  return hit;
}

interface DedicatedResponse {
  status?: string;
  slug?: string;
  message?: string;
  articleStatus?: string;
}

const generateDedicatedArticle = defineTool({
  name: "generate_dedicated_article",
  description:
    "Write one original article on a given subject for one of a site's menu topics. Calls for the same site must be at least 45 seconds apart.",
  minRole: "editor",
  perMinute: 10,
  input: {
    site: z.string().describe(SITE_HELP),
    topic: z.string().trim().min(1).max(100).describe("One of the site's menu topics"),
    subject: z.string().trim().min(3).max(500).describe("What the article is about"),
  },
  run: async ({ site, topic, subject }) => {
    const entry = await findSite(site);
    const domain = entry.domain;
    await assertNotGrid(domain);
    const topicName = await canonicalTopic(domain, entry.staging_branch, topic);

    const now = Date.now();
    const last = lastDedicatedAt.get(domain);
    if (last !== undefined && now - last < DEDICATED_SPACING_MS) {
      const wait = Math.ceil((DEDICATED_SPACING_MS - (now - last)) / 1000);
      throw new UserError(`Wait ${wait}s before the next article for ${domain}`);
    }
    lastDedicatedAt.set(domain, now);

    // The 2026-12-08 wording.
    const userPrompt = `For the ${topicName} section: ${subject}. Tag it ${topicName}.`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEDICATED_FETCH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${getAgentUrl()}/content-generate-dedicated`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ siteDomain: domain, branch: `staging/${domain}`, userPrompt }),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) return PENDING;
      console.error("[mcp] generate_dedicated_article fetch failed:", err);
      throw new UserError("The content pipeline isn't reachable right now");
    } finally {
      clearTimeout(timer);
    }

    const body = (await res.json().catch(() => ({}))) as DedicatedResponse;
    if (res.ok && body.status === "created" && typeof body.slug === "string") {
      revalidatePath(`/sites/${encodeURIComponent(domain)}`);
      return {
        created: true,
        slug: body.slug,
        ...(body.articleStatus ? { article_status: body.articleStatus } : {}),
      };
    }
    // The pipeline's message can carry internal detail (GitHub, AI errors): log it, don't return it.
    console.error("[mcp] generate_dedicated_article pipeline error:", domain, res.status, body.message ?? body);
    throw new UserError("The article writer returned an error. It was logged.");
  },
});

// ---------------------------------------------------------------------------
// fill_topics
// ---------------------------------------------------------------------------

const MAX_PER_TOPIC_JOB = 5;

/** Generation jobs for this site that are waiting, delayed or running now (UserError when the queue is down). */
export async function openGenerationJobs(domain: string): Promise<QueuedJobRef[]> {
  return openJobsFor(await liveQueue(), domain);
}

export interface FillOptions {
  minPerTopic: number;
  /** Never plan the site past this many visible articles. */
  maxTotal: number;
  /** Most articles one job (one topic) asks for. */
  maxPerJob: number;
  /**
   * Also top the site up towards this many articles, spread over the topics
   * that have a source (fewest first). Without it, only short topics are filled.
   */
  topUpTo?: number;
}

export interface FillEnqueued {
  topic: string;
  count: number;
  job_id: string | null;
}

export type FillOutcome =
  /** The site config couldn't be read (null): nothing is known about its sources. */
  | { kind: "no_config"; before: TopicCoverage }
  | { kind: "no_sources"; before: TopicCoverage }
  | { kind: "busy"; before: TopicCoverage; jobs: QueuedJobRef[] }
  | { kind: "queued"; before: TopicCoverage; enqueued: FillEnqueued[]; needs_dedicated: string[] };

interface PlannedFill {
  topic: string;
  source: string;
  count: number;
}

/** What to queue per topic, from the current counts. Pure. */
function planTopicFill(
  before: TopicCoverage,
  v2: string[],
  opts: FillOptions,
): { planned: PlannedFill[]; needsDedicated: string[] } {
  // Emptiest topics first, so a small headroom goes where it helps most.
  const short = [...before.topics]
    .filter((t) => t.count < opts.minPerTopic)
    .sort((a, b) => a.count - b.count);
  let room = Math.max(0, opts.maxTotal - before.total);
  const planned: PlannedFill[] = [];
  const needsDedicated: string[] = [];
  for (const t of short) {
    const source = matchTopicV2(t.topic, v2);
    if (!source) {
      needsDedicated.push(t.topic);
      continue;
    }
    const count = Math.min(opts.maxPerJob, opts.minPerTopic - t.count, room);
    if (count <= 0) continue;
    planned.push({ topic: t.topic, source, count });
    room -= count;
  }

  if (opts.topUpTo !== undefined) {
    let extra = Math.min(room, opts.topUpTo - before.total - planned.reduce((n, p) => n + p.count, 0));
    const candidates = before.topics
      .map((t) => ({ topic: t.topic, count: t.count, source: matchTopicV2(t.topic, v2) }))
      .filter((t): t is { topic: string; count: number; source: string } => t.source !== undefined);
    const plannedFor = (topic: string): PlannedFill | undefined => planned.find((p) => p.topic === topic);
    while (extra > 0) {
      // The topic with the fewest articles (counted + planned) that can still take one.
      let pick: (typeof candidates)[number] | undefined;
      let pickLevel = Infinity;
      for (const c of candidates) {
        const queued = plannedFor(c.topic)?.count ?? 0;
        if (queued >= opts.maxPerJob) continue;
        if (c.count + queued < pickLevel) {
          pick = c;
          pickLevel = c.count + queued;
        }
      }
      if (!pick) break;
      const entry = plannedFor(pick.topic);
      if (entry) entry.count += 1;
      else planned.push({ topic: pick.topic, source: pick.source, count: 1 });
      extra -= 1;
    }
  }
  return { planned, needsDedicated };
}

/**
 * fill_topics' work, shared with launch_site's `fill` step: from the CURRENT
 * staging counts, queue one generation job per topic that needs articles,
 * under the spending cap. Queues nothing while the site already has open jobs
 * (`busy`), so a re-run never double-queues.
 */
export async function fillTopicsCore(
  entry: DashboardSiteEntry,
  ctx: McpCtx,
  opts: FillOptions,
): Promise<FillOutcome> {
  const domain = entry.domain;
  await assertNotGrid(domain);
  // Staging: the jobs write there, so articles not yet applied to live already count.
  // Coverage counts the menu topics; the jobs target the topics_v2 sources.
  const [before, config] = await Promise.all([
    computeTopicCoverage(entry, opts.minPerTopic, "staging"),
    getSiteConfig(domain, entry.staging_branch ?? undefined),
  ]);
  if (config === null) return { kind: "no_config", before };
  const v2 = topicsV2Of(config);
  if (v2.length === 0) return { kind: "no_sources", before };
  const queue = await liveQueue();

  const openJobs = await openJobsFor(queue, domain);
  if (openJobs.length > 0) return { kind: "busy", before, jobs: openJobs };

  const { planned, needsDedicated } = planTopicFill(before, v2, opts);
  // Checked on the whole plan, so a refusal queues nothing.
  assertUnderSpendingCap(domain, openJobs, planned.reduce((n, p) => n + p.count, 0));

  const enqueued: FillEnqueued[] = [];
  for (const p of planned) {
    const job = await addJob(queue, jobData(domain, p.count, ctx, p.source));
    // `topic` is the menu name, matching `before.topics`.
    enqueued.push({ topic: p.topic, count: p.count, job_id: job.id ?? null });
  }
  return { kind: "queued", before, enqueued, needs_dedicated: needsDedicated };
}

const fillTopics = defineTool({
  name: "fill_topics",
  description:
    "Queue aggregator articles for each menu topic below the minimum, keeping the site under max_total. It returns the gaps it expects to remain, which need generate_dedicated_article.",
  minRole: "editor",
  perMinute: 10,
  input: {
    site: z.string().describe(SITE_HELP),
    min_per_topic: z.number().int().min(1).max(50).default(3),
    target_total: z.number().int().min(1).max(500).default(30),
    max_total: z.number().int().min(1).max(500).default(35),
  },
  run: async ({ site, min_per_topic, target_total, max_total }, ctx) => {
    if (target_total > max_total) throw new UserError("target_total can't be above max_total");
    const entry = await findSite(site);
    const domain = entry.domain;
    const outcome = await fillTopicsCore(entry, ctx, {
      minPerTopic: min_per_topic,
      maxTotal: max_total,
      maxPerJob: MAX_PER_TOPIC_JOB,
    });
    const before = outcome.before;
    // A config that couldn't be read has no sources as far as this tool can tell (as before).
    if (outcome.kind === "no_sources" || outcome.kind === "no_config") {
      return { before, enqueued: [], note: NO_TOPIC_SOURCES_NOTE };
    }
    if (outcome.kind === "busy") {
      assertJobSlot(domain, outcome.jobs);
      return { before, enqueued: [], reason: busyReason(domain), jobs: outcome.jobs };
    }

    const { enqueued, needs_dedicated: needsDedicated } = outcome;
    const added = new Map(enqueued.map((e) => [e.topic, e.count]));
    const queuedTotal = enqueued.reduce((n, e) => n + e.count, 0);
    return {
      before,
      enqueued,
      needs_dedicated: needsDedicated,
      ...(needsDedicated.length > 0 ? { note: "Use generate_dedicated_article for these" } : {}),
      // An estimate: the aggregator may not find enough stories for every job.
      still_short_after_jobs_estimate: {
        topics: before.topics
          .map((t) => ({ topic: t.topic, short_by: min_per_topic - t.count - (added.get(t.topic) ?? 0) }))
          .filter((t) => t.short_by > 0),
        total_short_by: Math.max(0, target_total - before.total - queuedTotal),
      },
    };
  },
});

// ---------------------------------------------------------------------------
// delete_article
// ---------------------------------------------------------------------------

const DELETE_EFFECT = "Removed from staging now; removed from the live site at the next Apply to Live";

const deleteArticle = defineTool({
  name: "delete_article",
  description:
    "Delete one article from a site's staging branch; it leaves the live site at the next Apply to Live. It asks for confirmation first: call without confirm_token to preview, then again with the token it returns.",
  minRole: "editor",
  perMinute: 20,
  destructive: true,
  input: {
    site: z.string().describe(SITE_HELP),
    slug: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "A slug is letters, digits, - and _")
      .max(200),
    confirm_token: z.string().min(1).max(200).optional(),
  },
  run: async ({ site, slug, confirm_token }, ctx) => {
    const entry = await findSite(site);
    if (!entry.staging_branch) throw new UserError(`${entry.domain} has no staging branch`);
    // The confirm hash covers exactly this object, both times.
    const key = { site: entry.domain, slug };

    if (confirm_token === undefined) {
      const meta = await getArticleMeta(entry.domain, slug, entry.staging_branch);
      if (!meta || meta.status === "deleted") throw new UserError(`No article ${slug} on ${entry.domain}`);
      const token = await createConfirm(ctx.email, "delete_article", key);
      return {
        dry_run: true,
        will_delete: { site: entry.domain, slug, title: meta.title ?? slug },
        effect: DELETE_EFFECT,
        confirm_token: token,
      };
    }

    if (!(await useConfirm(confirm_token, ctx.email, "delete_article", key))) {
      throw new UserError(CONFIRM_FAILED);
    }
    // It may have gone since the dry run (another delete, a rename).
    const current = await getArticleMeta(entry.domain, slug, entry.staging_branch);
    if (!current || current.status === "deleted") throw new UserError(`No article ${slug} on ${entry.domain}`);
    // Git delete + staging KV + Mongo "deleted" mark (the dashboard's own delete).
    await deleteArticleFromStagingCore(entry.domain, slug);
    return { deleted: true };
  },
});

export const CONTENT_TOOLS: readonly ToolRegistrar[] = [
  generateArticles,
  generateDedicatedArticle,
  fillTopics,
  deleteArticle,
];
