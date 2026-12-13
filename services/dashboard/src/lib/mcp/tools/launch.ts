import { z } from "zod";
import { getSiteConfig } from "@/lib/db/site-configs";
import { defaultHeaderSizes } from "@/lib/site-create";
import type { LiveVerifyResult } from "@/lib/live-verify";
import { defineTool, UserError, type McpCtx, type ToolRegistrar } from "../define-tool";
import {
  cancelJob,
  listJobs,
  registerJobKind,
  resumeJob,
  startJob,
  type JobHandle,
  type StepControl,
} from "../jobs";
import { findSite, normalizeDomainInput } from "../site-id";
import { checkGroupIds } from "../site-options";
import {
  CREATE_SITE_BASE_INPUT,
  heldByOpenJob,
  LAUNCH_SITE_JOB,
  openLaunchFor,
  runCreateSite,
  validateCreateSiteArgs,
  type CreateSiteJobInput,
} from "./create";
import { fillTopicsCore, openGenerationJobs, type FillEnqueued, type FillOutcome } from "./content";
import { computeTopicCoverage, groupsOf } from "./read";
import { applySiteChanges, checkGa4, checkHeaderSizes, type HeaderSizes } from "./setup";
import {
  attachDomainUnderLock,
  checkDomainNotAttached,
  zoneIdFor,
  type AttachResult,
} from "./domain-attach";
import type { ExtraHostnamesReport } from "@/lib/extra-hostnames";
import { MIN_PER_TOPIC, publishUnderLock, READY_GROUP, refusal, runGoLiveChecks, verifyLiveEntry } from "./golive";
import { sleep } from "../timing";

/**
 * `launch_site`: one background job that takes a new site from nothing to live.
 *
 * Steps (jobs.ts: a failed or interrupted step re-runs IN FULL on resume, so each is safe to re-run):
 *  1. `create`, `wait_preview`: `runCreateSite` (slug claim, `site-create` lock, created marker).
 *  2. `fill`: queue the shortfall from the CURRENT staging counts (every menu topic to 3, the site
 *     to 32, never past 35) under the spending cap. While the site has open generation jobs it
 *     waits for them (60 s polls, up to 30 min) and then plans; only a timeout skips it.
 *  3. `wait_articles`: poll the site's open generation jobs every 60 s, up to 45 min (then skipped).
 *  4. `coverage`; if a menu topic is below 3, `coverage_gate` waits for confirmation (add dedicated
 *     articles, then resume) and `coverage_recheck` fails the job if it is still short.
 *  5. `settings`: GA4, header sizes, and `ready` ADDED to the site's groups.
 *  6. `confirm_go_live`: waits for the person's confirmation with a summary of the site.
 *  7. `go_live` (the go-live checks, then goLiveCore: Staging → Ready, under `publish:<site>`),
 *     `attach` (Live on the custom domain; it promotes staging to production, under `site-create`),
 *     `verify` (recorded, never fails the job).
 */

/** The site bar (with golive's MIN_PER_TOPIC). */
const TARGET_ARTICLES = 32;
const MAX_ARTICLES = 35;
/** Most articles queued for one topic in one fill. */
const MAX_PER_TOPIC_JOB = 10;

export const ARTICLES_POLL_MS = 60_000;
export const ARTICLES_WAIT_MS = 45 * 60_000;
const ARTICLES_TIMEOUT_NOTE =
  "Generation jobs were still open after 45 minutes; coverage was checked with the articles written so far.";
const VERIFY_RETRY_NOTE = "Some live checks failed; DNS and caches can take a few minutes, so run verify_live again later.";
/** At the fill step, how long to wait for generation jobs the site already has before planning. */
export const FILL_BUSY_WAIT_MS = 30 * 60_000;
const FILL_BUSY_NOTE =
  "The site still had other generation jobs open after 30 minutes, so this fill queued nothing; coverage counts what those jobs wrote.";

export type LaunchJobInput = CreateSiteJobInput & {
  ga4: string;
  /** The custom domain, normalized (also stored as `domain` for the wizard form). */
  custom_domain: string;
  /** Looked up from Cloudflare at call time. */
  zone_id: string;
  header?: HeaderSizes;
};

interface TopicCount {
  topic: string;
  count: number;
}

interface CoverageState {
  total: number;
  topics: TopicCount[];
  /** Menu topics below MIN_PER_TOPIC. */
  needs_dedicated: TopicCount[];
}

interface LaunchResult {
  site: string;
  staging_url: string;
  custom_domain: string;
  live_url: string;
  status: string;
  /** www. on the worker and en. on a cf-static-mkt Pages project. */
  extra_hostnames?: ExtraHostnamesReport;
  verify: LiveVerifyResult & { error?: string };
}

function configUnreadable(site: string): UserError {
  return new UserError(`Couldn't read ${site}'s config right now; resume this job with resume_job in a minute.`);
}

/** Only the header sizes that are set (the tool input and the job input carry optional ones). */
function pickHeader(h: HeaderSizes | undefined): HeaderSizes {
  const out: HeaderSizes = {};
  if (h?.logo_height !== undefined) out.logo_height = h.logo_height;
  if (h?.logo_height_footer !== undefined) out.logo_height_footer = h.logo_height_footer;
  if (h?.menu_item_font_size !== undefined) out.menu_item_font_size = h.menu_item_font_size;
  return out;
}

/**
 * Call `check` every ARTICLES_POLL_MS until it returns a value (not undefined)
 * or `waitMs` has passed; null on timeout. A thrown check fails the poll,
 * unless `notYetOnError` is set: then it is logged and counts as "not yet".
 */
async function pollUntil<T>(
  check: () => Promise<T | undefined>,
  waitMs: number,
  notYetOnError?: string,
): Promise<T | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (err) {
      if (notYetOnError === undefined) throw err;
      console.warn(`[mcp] launch_site: ${notYetOnError}:`, err instanceof Error ? err.message : err);
    }
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await sleep(Math.min(ARTICLES_POLL_MS, left));
  }
}

function listCounts(topics: TopicCount[]): string {
  return topics.map((t) => `${t.topic} (${t.count})`).join(", ");
}

// ---------------------------------------------------------------------------
// Step bodies
// ---------------------------------------------------------------------------

interface FillStepOutput {
  enqueued: FillEnqueued[];
  needs_dedicated?: string[];
  /** Set when the step was skipped: why. */
  skipped?: string;
}

async function fillStep(site: string, ctx: McpCtx, s: StepControl): Promise<FillStepOutput> {
  const entry = await findSite(site);
  // Jobs the site already has (another person's, or this job's earlier run): wait for them, then plan.
  // Errors (queue down, spending cap) fail the step; resume_job runs it again.
  const outcome = await pollUntil<Exclude<FillOutcome, { kind: "busy" }>>(
    async () => {
      const o = await fillTopicsCore(entry, ctx, {
        minPerTopic: MIN_PER_TOPIC,
        maxTotal: MAX_ARTICLES,
        maxPerJob: MAX_PER_TOPIC_JOB,
        topUpTo: TARGET_ARTICLES,
      });
      return o.kind === "busy" ? undefined : o;
    },
    FILL_BUSY_WAIT_MS,
  );
  if (outcome === null) {
    s.skip(FILL_BUSY_NOTE);
    return { enqueued: [], skipped: FILL_BUSY_NOTE };
  }
  // A null config (e.g. a soft-failed Mongo upsert) must not pass for "no sources".
  if (outcome.kind === "no_config") throw configUnreadable(site);
  if (outcome.kind === "no_sources") {
    const note = "The site has no per-topic sources, so nothing was queued.";
    s.skip(note);
    return { enqueued: [], skipped: note };
  }
  const queued = outcome.enqueued.reduce((n, e) => n + e.count, 0);
  s.note(queued > 0 ? `Queued ${queued} articles over ${outcome.enqueued.length} topic(s).` : "Nothing to queue.");
  return { enqueued: outcome.enqueued, needs_dedicated: outcome.needs_dedicated };
}

async function waitForArticles(site: string, s: StepControl): Promise<void> {
  // The queue being briefly unreachable just means "not done yet".
  const gone = await pollUntil(
    async () => ((await openGenerationJobs(site)).length === 0 ? true : undefined),
    ARTICLES_WAIT_MS,
    "queue poll failed",
  );
  if (gone === null) s.skip(ARTICLES_TIMEOUT_NOTE);
}

async function coverageNow(site: string): Promise<CoverageState> {
  const coverage = await computeTopicCoverage(await findSite(site), MIN_PER_TOPIC, "staging");
  // Every launched site has 4–5 menu topics; none means its config couldn't be read.
  if (coverage.topics.length === 0) throw configUnreadable(site);
  const topics = coverage.topics.map((t) => ({ topic: t.topic, count: t.count }));
  return { total: coverage.total, topics, needs_dedicated: topics.filter((t) => t.count < MIN_PER_TOPIC) };
}

function coverageGateSummary(
  site: string,
  stagingUrl: string,
  coverage: CoverageState,
  fill: FillStepOutput,
): Record<string, unknown> {
  return {
    site,
    staging_url: stagingUrl,
    message: `Some menu topics have fewer than ${MIN_PER_TOPIC} articles after the aggregator fill.`,
    ...(fill.skipped ? { fill_note: fill.skipped } : {}),
    needs_dedicated: coverage.needs_dedicated,
    next:
      `Add dedicated articles with generate_dedicated_article (site ${site}, one of the topics above) until each has at least ${MIN_PER_TOPIC}, ` +
      "then call get_job for a confirm_token and resume_job with it.",
    will: "Confirming rechecks the topic coverage, then sets GA4, the header sizes and the ready group, and stops again before going live.",
  };
}

async function settingsStep(input: LaunchJobInput): Promise<Record<string, unknown>> {
  const entry = await findSite(input.slug);
  const config = await getSiteConfig(entry.domain, entry.staging_branch ?? undefined);
  // Without the config the site's groups are unknown: saving would replace them with just `ready`.
  if (config === null) throw configUnreadable(entry.domain);
  // Added to the site's own groups, never replacing them.
  const groups = [...new Set([...groupsOf(config), READY_GROUP])];
  const header = { ...defaultHeaderSizes(input.site_name), ...pickHeader(input.header) };
  const { updated } = await applySiteChanges(entry.domain, { ga4: input.ga4, ...header, groups });
  return { ga4: input.ga4, groups, header, updated };
}

function notReady(site: string, failed: Parameters<typeof refusal>[1]): UserError {
  return new UserError(refusal(site, failed, "Fix them, then resume this job with resume_job."));
}

async function goLiveSummary(input: LaunchJobInput, stagingUrl: string): Promise<Record<string, unknown>> {
  const entry = await findSite(input.slug);
  const [checks, coverage] = await Promise.all([runGoLiveChecks(entry), coverageNow(input.slug)]);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) throw notReady(entry.domain, failed);
  const domain = input.custom_domain;
  return {
    site: entry.domain,
    site_name: input.site_name,
    staging_url: stagingUrl,
    topics: coverage.topics,
    total_articles: coverage.total,
    ga4: input.ga4,
    custom_domain: domain,
    checks: checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail })),
    will:
      `Publish ${entry.domain}'s staging branch to production (status Ready), then attach ${domain} ` +
      `(register it on the worker, copy staging KV to production, turn on email routing) so the site is Live on https://${domain}, ` +
      "then check the live site.",
    next: "Show this to the person. If they agree, call get_job for a confirm_token and resume_job with it.",
  };
}

async function goLiveStep(site: string): Promise<Record<string, unknown>> {
  // Re-checked here: the site may have changed since the summary was shown.
  const checks = await runGoLiveChecks(await findSite(site));
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) throw notReady(site, failed);
  return publishUnderLock(site, "go_live");
}

async function verifyStep(site: string, domain: string, s: StepControl): Promise<LaunchResult["verify"]> {
  try {
    const entry = await findSite(site);
    const result = await verifyLiveEntry({ ...entry, custom_domain: entry.custom_domain ?? domain });
    if (!result.all_ok) s.note(VERIFY_RETRY_NOTE);
    return result;
  } catch (err) {
    let message: string;
    if (err instanceof UserError) {
      message = err.message;
    } else {
      console.error("[mcp] launch_site: verify failed:", site, err);
      message = "The live checks couldn't run; it has been logged.";
    }
    s.note(`${message} Run verify_live later.`);
    return { checks: [], all_ok: false, hostnames: [], error: message };
  }
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

export async function runLaunchSite(job: JobHandle<LaunchJobInput>): Promise<LaunchResult> {
  const input = job.input;
  const created = await runCreateSite(job);
  const site = created.site;

  const fill = await job.step("fill", (s) => fillStep(site, job.ctx, s));
  await job.step("wait_articles", (s) => waitForArticles(site, s));

  const coverage = await job.step("coverage", () => coverageNow(site));
  const short = coverage.needs_dedicated.length > 0;
  await job.step("coverage_gate", async (s): Promise<void> => {
    if (!short) {
      s.skip(`Every menu topic has at least ${MIN_PER_TOPIC} articles.`);
      return;
    }
    await job.waitForConfirm(coverageGateSummary(site, created.staging_url, coverage, fill));
  });
  await job.step("coverage_recheck", async (s): Promise<CoverageState | undefined> => {
    if (!short) {
      s.skip("Coverage was already fine.");
      return undefined;
    }
    const now = await coverageNow(site);
    if (now.needs_dedicated.length > 0) {
      throw new UserError(
        `Still below ${MIN_PER_TOPIC} articles: ${listCounts(now.needs_dedicated)}. ` +
          "Add articles with generate_dedicated_article, then resume this job with resume_job.",
      );
    }
    return now;
  });

  await job.step("settings", () => settingsStep(input));
  await job.step("confirm_go_live", async () => job.waitForConfirm(await goLiveSummary(input, created.staging_url)));

  await job.step("go_live", () => goLiveStep(site));
  const attached: AttachResult = await job.step("attach", () =>
    attachDomainUnderLock({ site, domain: input.custom_domain, zone_id: input.zone_id }),
  );
  const verify = await job.step("verify", (s) => verifyStep(site, input.custom_domain, s));

  return {
    site,
    staging_url: created.staging_url,
    custom_domain: input.custom_domain,
    live_url: `https://${input.custom_domain}`,
    status: attached.status,
    ...(attached.extra_hostnames ? { extra_hostnames: attached.extra_hostnames } : {}),
    verify,
  };
}

registerJobKind(LAUNCH_SITE_JOB, runLaunchSite);

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const launchSite = defineTool({
  name: "launch_site",
  description:
    "Create a site, fill its topics, set GA4, header and the ready group, then (after the person confirms the summary from get_job via resume_job) take it live on its custom domain and check it. Runs as one background job; follow it with get_job.",
  minRole: "editor",
  perMinute: 3,
  destructive: true,
  input: {
    ...CREATE_SITE_BASE_INPUT,
    ga4: z.string().describe("GA4 measurement id, like G-ABC123XYZ9"),
    custom_domain: z.string().min(1).max(253).describe("The domain to go live on, a zone from list_available_zones"),
    header: z
      .object({
        logo_height: z.number().optional().describe("32 to 96, even; default 62 (56 for long names)"),
        logo_height_footer: z.number().optional().describe("24 to 96, even; default 76"),
        menu_item_font_size: z.number().optional().describe("10 to 24; default 15"),
      })
      .optional(),
  },
  async run(args, ctx: McpCtx) {
    const { ga4, custom_domain: rawDomain, header, ...createArgs } = args;
    const customDomain = normalizeDomainInput(rawDomain);
    checkGa4(ga4);
    if (header) checkHeaderSizes(header);

    const createInput = await validateCreateSiteArgs({ ...createArgs, domain: customDomain }, ctx);
    await checkDomainNotAttached(customDomain);
    const zoneId = await zoneIdFor(customDomain);
    const pending = await openLaunchFor(customDomain);
    if (pending) throw heldByOpenJob(`${customDomain} is already being launched`, pending, ctx.email);
    // The settings step adds it; better to know now than after 45 minutes.
    await checkGroupIds([READY_GROUP]);

    const cleanHeader = pickHeader(header);

    const input: LaunchJobInput = {
      ...createInput,
      ga4,
      custom_domain: customDomain,
      zone_id: zoneId,
      ...(Object.keys(cleanHeader).length > 0 ? { header: cleanHeader } : {}),
    };
    const { job_id } = await startJob(LAUNCH_SITE_JOB, input, ctx, runLaunchSite);
    return {
      job_id,
      note: "The launch is running. Poll get_job; it stops for the person's confirmation before going live (and earlier if a topic needs dedicated articles).",
    };
  },
});

const resumeJobTool = defineTool({
  name: "resume_job",
  description:
    "Continue an MCP job that was interrupted, failed, or is waiting for confirmation (pass the confirm_token from get_job after the person agreed to its summary). Finished steps are not run again.",
  minRole: "editor",
  perMinute: 10,
  destructive: true,
  input: {
    job_id: z.string().min(1).max(200),
    confirm_token: z.string().min(1).max(200).optional(),
  },
  run: async ({ job_id, confirm_token }, ctx) => {
    await resumeJob(job_id, ctx, confirm_token);
    return { job_id, status: "running", note: "Poll get_job with this job_id." };
  },
});

const cancelJobTool = defineTool({
  name: "cancel_job",
  description:
    "Cancel an MCP job (your own; admins can cancel anyone's) that is waiting for confirmation or was interrupted; it ends failed and can't be resumed. Use it to abandon a launch so its domain can be launched again.",
  minRole: "editor",
  perMinute: 10,
  destructive: true,
  input: { job_id: z.string().min(1).max(200) },
  run: async ({ job_id }, ctx) => cancelJob(job_id, ctx),
});

const listMyJobs = defineTool({
  name: "list_my_jobs",
  description: "List your last 20 MCP jobs, newest first. Use get_job for one job's logs or confirm_token.",
  minRole: "viewer",
  perMinute: 60,
  input: {},
  run: async (_args, ctx) => {
    const jobs = await listJobs(ctx, 20);
    return {
      jobs: jobs.map((j) => {
        const { logs, ...rest } = j;
        void logs;
        return rest;
      }),
    };
  },
});

export const LAUNCH_TOOLS: readonly ToolRegistrar[] = [launchSite, resumeJobTool, cancelJobTool, listMyJobs];
