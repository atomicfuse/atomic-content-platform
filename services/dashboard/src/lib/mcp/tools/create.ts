import { z } from "zod";
import { getDashboardIndex } from "@/lib/db/dashboard-index";
import { isReservedSiteId } from "@/lib/reserved-site-ids";
import { workerPreviewUrl } from "@/lib/constants";
import {
  buildWizardForm,
  createSiteCore,
  randomWeekdays,
  WEEKDAYS,
  type CreateSiteInput,
  type Weekday,
} from "@/lib/site-create";
import { getMcpDb, MCP_COLLECTIONS } from "../collections";
import { defineTool, UserError, type McpCtx, type ToolRegistrar } from "../define-tool";
import {
  effectiveJobStatus,
  registerJobKind,
  startJob,
  type JobHandle,
  type JobStatus,
  type StepControl,
} from "../jobs";
import { isDuplicateKey, LOCK_BUSY_MESSAGE, withLock } from "../locks";
import { LOCK_BUSY_IN_JOB, SITE_CREATE_LOCK, SITE_CREATE_LOCK_TTL_MS, SITE_CREATE_LOCK_WAIT_MS } from "../lock-names";
import { checkGroupIds, checkPreferredDays, resolveVertical } from "../site-options";
import { normalizeDomainInput } from "../site-id";
import { sleep } from "../timing";

/**
 * `create_site`: the dashboard's site wizard as an MCP background job.
 *
 * Steps (see jobs.ts: a failed or interrupted step re-runs in full on resume):
 *  1. `create`: claim the slug for this job, then under the network-wide
 *     `site-create` lock create the staging branch, site files and
 *     dashboard-index entry (`createSiteCore`). Safe to re-run: when the slug is
 *     already in the index with a staging branch AND the slug claim was already
 *     this job's when the step started AND it is marked `created` (set right after
 *     this job's createSiteCore succeeded), an earlier run of this job made it, so
 *     the step is skipped. Any other existing site is refused.
 *
 * Slug claims: one row per slug in `mcp_locks`, `_id: "site-slug:<slug>"`,
 * `holder: "job:<job id>"`, inserted atomically (unique `_id`). A claim held
 * by an open job (queued, waiting_confirm, or running with a fresh heartbeat)
 * blocks every other job for that slug; a claim whose job is done, failed,
 * interrupted (stale heartbeat, jobs.ts's rule) or gone is taken over
 * (compare-and-swap on the old holder, `created` reset to false).
 * A job that ends done releases its claim (the index entry guards the slug
 * from then on); a failed one keeps it so a resume still finds it "held".
 * Claims also expire after 30 days through the collection's TTL index.
 *  2. `wait_preview`: poll the staging preview until it answers 2xx (up to 180 s);
 *     if it doesn't, the step is skipped with a note and the job still ends done.
 */

export const CREATE_SITE_JOB = "create_site";
/** launch_site's job kind: it creates a site with `runCreateSite`, so it claims slugs too. */
export const LAUNCH_SITE_JOB = "launch_site";
/** Job kinds that create a site from `input.slug`. */
const SLUG_JOB_KINDS = [CREATE_SITE_JOB, LAUNCH_SITE_JOB];
const CLAIM_TTL_MS = 30 * 24 * 3600_000;
/** Stored statuses that may still hold a slug (a `running` one only while its heartbeat is fresh). */
export const OPEN_STATUSES: JobStatus[] = ["queued", "running", "waiting_confirm"];

export const PREVIEW_POLL_MS = 5_000;
export const PREVIEW_WAIT_MS = 180_000;
const PREVIEW_REQUEST_TIMEOUT_MS = 10_000;
export const PREVIEW_SYNCING_NOTE = "preview still syncing; it usually appears within a few minutes";

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MIN_TOPICS = 4;
const MAX_TOPICS = 5;

/** The job's stored input: the tool input with `preferred_days` decided, so a re-run builds the same form. */
export type CreateSiteJobInput = CreateSiteInput & { preferred_days: Weekday[] };

export interface CreateSiteResult {
  site: string;
  staging_url: string;
  preferred_days: Weekday[];
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function checkSlug(slug: string): void {
  if (!SLUG.test(slug) || slug.includes("--")) {
    throw new UserError(
      `The slug "${slug}" isn't valid: use 1–63 lowercase letters, digits and single hyphens, not starting or ending with a hyphen.`,
    );
  }
  if (isReservedSiteId(slug)) {
    throw new UserError(`"${slug}" is reserved by the platform; choose a different slug.`);
  }
}

function checkTopics(topics: CreateSiteInput["topics"]): void {
  if (topics.length < MIN_TOPICS || topics.length > MAX_TOPICS) {
    throw new UserError(`A site needs ${MIN_TOPICS}–${MAX_TOPICS} menu topics; you gave ${topics.length}.`);
  }
  const seen = new Set<string>();
  for (const t of topics) {
    const key = t.name.trim().toLowerCase();
    if (seen.has(key)) throw new UserError(`Topic names must be different; "${t.name}" is repeated.`);
    seen.add(key);
  }
}

export interface CreateJobRow {
  _id: string;
  kind: string;
  owner: string;
  status: JobStatus;
  heartbeat_at: Date;
  input: { slug: string; custom_domain?: string };
}

/**
 * The refusal when an open job (see `stillOpen`) holds a slug or domain:
 * `<what> by <owner> (job <id>, <state>).` The owner is told to check or cancel
 * it; anyone else, who can't see the job, that the owner or an admin can cancel it.
 */
export function heldByOpenJob(what: string, row: CreateJobRow, callerEmail: string): UserError {
  const state = row.status === "waiting_confirm" ? "waiting for confirmation" : effectiveJobStatus(row);
  const next =
    row.owner === callerEmail
      ? "Check it with get_job, or cancel it with cancel_job."
      : "They or an admin can cancel it with cancel_job.";
  return new UserError(`${what} by ${row.owner} (job ${row._id}, ${state}). ${next}`);
}

function beingCreatedError(slug: string, row: CreateJobRow, callerEmail: string): UserError {
  return heldByOpenJob(`"${slug}" is already being created`, row, callerEmail);
}

interface SlugClaim {
  _id: string;
  holder: string;
  /** Set once this holder's `createSiteCore` call succeeded. */
  created: boolean;
  claimed_at: Date;
  expires_at: Date;
}

/**
 * True while the job may still create its slug: queued, waiting for
 * confirmation, or running with a fresh heartbeat. An interrupted job (running,
 * stale heartbeat; jobs.ts's own rule) no longer holds the slug: it may never be
 * resumed, and if it is, its step re-checks the claim and refuses.
 */
export function stillOpen(row: Pick<CreateJobRow, "status" | "heartbeat_at">): boolean {
  return effectiveJobStatus(row) !== "interrupted" && OPEN_STATUSES.includes(row.status);
}

/** An open `create_site` or `launch_site` job for this slug (any owner), if there is one. */
async function unfinishedCreateJob(slug: string): Promise<CreateJobRow | null> {
  const db = await getMcpDb();
  const rows = await db
    .collection<CreateJobRow>(MCP_COLLECTIONS.jobs)
    .find({ kind: { $in: SLUG_JOB_KINDS }, "input.slug": slug, status: { $in: OPEN_STATUSES } })
    .toArray();
  return rows.find(stillOpen) ?? null;
}

/**
 * An open launch_site job for this custom domain (any owner), if there is one.
 * It holds the domain until it finishes, fails or is cancelled with cancel_job.
 */
export async function openLaunchFor(domain: string): Promise<CreateJobRow | null> {
  const db = await getMcpDb();
  const rows = await db
    .collection<CreateJobRow>(MCP_COLLECTIONS.jobs)
    .find({ kind: LAUNCH_SITE_JOB, "input.custom_domain": domain, status: { $in: OPEN_STATUSES } })
    .toArray();
  return rows.find(stillOpen) ?? null;
}

/** What this run holds: whether the claim predates it, and whether this job already created the site. */
interface ClaimState {
  held: boolean;
  created: boolean;
}

/**
 * Claim `slug` for this job. `held`: this job already held the claim (an earlier
 * run of it took it), with `created` as that run left it; otherwise the claim was
 * taken now (`created: false`). Refused while another open job holds it.
 */
async function claimSlug(slug: string, jobId: string, ownerEmail: string): Promise<ClaimState> {
  const db = await getMcpDb();
  const claims = db.collection<SlugClaim>(MCP_COLLECTIONS.locks);
  const id = `site-slug:${slug}`;
  const holder = `job:${jobId}`;
  // Two tries: the row can vanish (TTL) between the failed insert and the read.
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = new Date();
    const fields = { holder, created: false, claimed_at: now, expires_at: new Date(now.getTime() + CLAIM_TTL_MS) };
    try {
      await claims.insertOne({ _id: id, ...fields });
      return { held: false, created: false };
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }
    const current = await claims.findOne({ _id: id });
    if (!current) continue;
    if (current.holder === holder) return { held: true, created: current.created === true };
    const otherId = current.holder.replace(/^job:/, "");
    const other = await db.collection<CreateJobRow>(MCP_COLLECTIONS.jobs).findOne({ _id: otherId });
    if (other && stillOpen(other)) throw beingCreatedError(slug, other, ownerEmail);
    // Its job is finished, interrupted or gone: take the claim over (resetting `created`),
    // unless someone else just did.
    const took = await claims.findOneAndUpdate({ _id: id, holder: current.holder }, { $set: fields });
    if (took) return { held: false, created: false };
  }
  throw new UserError(`"${slug}" is being claimed by another create_site job right now; try again in a minute.`);
}

/**
 * Record on this job's claim that its `createSiteCore` call succeeded. Best
 * effort: the site exists either way and this run carries on; a lost mark only
 * means a later resume refuses ("already exists") instead of skipping.
 */
async function markCreated(slug: string, jobId: string): Promise<void> {
  try {
    const db = await getMcpDb();
    await db
      .collection<SlugClaim>(MCP_COLLECTIONS.locks)
      .updateOne({ _id: `site-slug:${slug}`, holder: `job:${jobId}` }, { $set: { created: true } });
  } catch (err) {
    console.error("[mcp] create_site: could not mark the slug claim created:", slug, err instanceof Error ? err.message : err);
  }
}

/** Drop this job's claim once it is done (best effort: the TTL removes it anyway). */
async function releaseSlug(slug: string, jobId: string): Promise<void> {
  try {
    const db = await getMcpDb();
    await db.collection<SlugClaim>(MCP_COLLECTIONS.locks).deleteOne({ _id: `site-slug:${slug}`, holder: `job:${jobId}` });
  } catch (err) {
    console.error("[mcp] create_site: slug claim release failed:", slug, err instanceof Error ? err.message : err);
  }
}

/** `createSiteCore`'s own messages that are safe and useful to show, as UserErrors. */
const KNOWN_CORE_ERRORS: readonly RegExp[] = [
  /^Site files deployed but dashboard index update failed/,
  /^A site with slug ".*" already exists/,
  /is reserved by the platform/,
];

function asKnownCoreError(err: unknown): unknown {
  if (err instanceof Error && !(err instanceof UserError) && KNOWN_CORE_ERRORS.some((re) => re.test(err.message))) {
    return new UserError(err.message);
  }
  return err;
}

interface ExistingSite {
  deleted: boolean;
  staging_branch: string | null;
  preview_url: string | null;
}

/** The slug's dashboard-index entry, live or in the trash. */
async function findExisting(slug: string): Promise<ExistingSite | null> {
  const index = await getDashboardIndex({ fresh: true });
  const live = index.sites.find((s) => s.domain === slug);
  if (live) return { deleted: false, staging_branch: live.staging_branch, preview_url: live.preview_url };
  const deleted = (index.deleted ?? []).find((s) => s.domain === slug);
  if (deleted) return { deleted: true, staging_branch: deleted.staging_branch, preview_url: deleted.preview_url };
  return null;
}

function takenError(slug: string, existing: ExistingSite): UserError {
  return existing.deleted
    ? new UserError(`A deleted site called "${slug}" is still in the trash; restore it or choose a different slug.`)
    : new UserError(`A site called "${slug}" already exists; choose a different slug.`);
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

async function previewIsUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(PREVIEW_REQUEST_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForPreview(url: string, s: StepControl): Promise<void> {
  const deadline = Date.now() + PREVIEW_WAIT_MS;
  for (;;) {
    if (await previewIsUp(url)) return;
    const left = deadline - Date.now();
    if (left <= 0) {
      s.skip(PREVIEW_SYNCING_NOTE);
      return;
    }
    await sleep(Math.min(PREVIEW_POLL_MS, left));
  }
}

export async function runCreateSite(job: JobHandle<CreateSiteJobInput>): Promise<CreateSiteResult> {
  const input = job.input;
  const slug = input.slug;

  const created = await job.step("create", async (s) => {
    // Before the lock, so a second job for the same slug is refused at once.
    const claim = await claimSlug(slug, job.id, job.ctx.email);
    return withLock(
      SITE_CREATE_LOCK,
      SITE_CREATE_LOCK_TTL_MS,
      async (): Promise<{ staging_url: string }> => {
        // Checked under the lock. A slug already in the index with a staging branch is
        // skipped only when this job held the claim before this run AND recorded on it
        // that its own createSiteCore call succeeded. Anything else (another job, the
        // wizard UI, a takeover) is someone else's site.
        const existing = await findExisting(slug);
        if (existing) {
          if (claim.held && claim.created && !existing.deleted && existing.staging_branch) {
            s.skip(`site "${slug}" already exists (created by an earlier run of this job)`);
            return { staging_url: existing.preview_url ?? workerPreviewUrl(slug) };
          }
          throw takenError(slug, existing);
        }
        try {
          const { stagingUrl } = await createSiteCore(buildWizardForm(input));
          // If this mark is lost (crash just before it, or a Mongo blip), a resume refuses
          // with "already exists" rather than skipping: a false failure, never a false "done".
          await markCreated(slug, job.id);
          return { staging_url: stagingUrl };
        } catch (err) {
          throw asKnownCoreError(err);
        }
      },
      { waitMs: SITE_CREATE_LOCK_WAIT_MS, holder: `job:${job.id}` },
    ).catch((err: unknown) => {
      // Waited the full time: the job fails; the person resumes it later.
      if (err instanceof UserError && err.message === LOCK_BUSY_MESSAGE) throw new UserError(LOCK_BUSY_IN_JOB);
      throw err;
    });
  });

  await job.step("wait_preview", (s) => waitForPreview(created.staging_url, s));
  await releaseSlug(slug, job.id);

  return { site: slug, staging_url: created.staging_url, preferred_days: input.preferred_days };
}

registerJobKind(CREATE_SITE_JOB, runCreateSite);

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

const topicInput = z.object({
  name: z.string().trim().min(1).max(60).describe("Menu topic name, e.g. Dog Training"),
  filter: z
    .object({
      category_ids: z.array(z.string()).describe("Content Aggregator category ids"),
      tag_ids: z.array(z.string()).describe("Content Aggregator tag ids"),
    })
    .nullable()
    .describe("The topic's aggregator filter (from suggest_topics), or null to fill it in later"),
});

/** create_site's input without `domain`; launch_site adds its own fields to it. */
export const CREATE_SITE_BASE_INPUT = {
  slug: z.string().describe("Site id: lowercase letters, digits and single hyphens, e.g. wagnotes"),
  site_name: z.string().trim().min(1).max(80).describe("Display name, e.g. Wag Notes"),
  vertical: z.string().trim().min(1).describe("Main category, a Content Aggregator vertical name, e.g. Pets"),
  topics: z.array(topicInput).describe("4–5 menu topics"),
  tagline: z.string().optional(),
  theme: z.string().optional().describe("One-line site theme that guides the content"),
  audience: z.string().optional(),
  tone: z.string().optional(),
  preferred_days: z
    .array(z.enum(WEEKDAYS))
    .optional()
    .describe("1–2 publishing days; default 2 random weekdays"),
  articles_per_day: z.union([z.literal(1), z.literal(2)]).optional().describe("Default 1"),
  company: z
    .enum(["ATL", "NGC"])
    .optional()
    .describe("Only when the person names a company; leave it out for no company (the default)"),
  groups: z.array(z.string()).optional().describe("Existing group ids, in merge order"),
};

const CREATE_SITE_INPUT = {
  ...CREATE_SITE_BASE_INPUT,
  domain: z.string().optional().describe("The custom domain it will go live on, if known, e.g. wagnotes.com"),
};

export type CreateSiteArgs = z.infer<z.ZodObject<typeof CREATE_SITE_INPUT>>;

/**
 * create_site's call-time checks (slug, topics, days, domain, existing or
 * in-progress site, vertical, groups), returning the job's stored input.
 * Shared with launch_site.
 */
export async function validateCreateSiteArgs(args: CreateSiteArgs, ctx: McpCtx): Promise<CreateSiteJobInput> {
  checkSlug(args.slug);
  checkTopics(args.topics);
  checkPreferredDays(args.preferred_days);
  const domain = args.domain !== undefined ? normalizeDomainInput(args.domain) : undefined;

  const existing = await findExisting(args.slug);
  if (existing) throw takenError(args.slug, existing);
  // The core writes the index entry last, so a create in progress isn't in the index yet.
  const pending = await unfinishedCreateJob(args.slug);
  if (pending) throw beingCreatedError(args.slug, pending, ctx.email);

  const vertical = await resolveVertical(args.vertical);
  if (args.groups !== undefined) await checkGroupIds(args.groups);

  return {
    ...args,
    ...(domain !== undefined ? { domain } : {}),
    vertical: vertical.name,
    vertical_id: vertical.id,
    preferred_days: args.preferred_days ?? randomWeekdays(2),
  };
}

const createSite = defineTool({
  name: "create_site",
  description:
    "Create a new site (staging branch, config, dashboard entry and logo) from the wizard defaults, as a background job that also waits for the staging preview. Returns a job_id; follow it with get_job.",
  minRole: "editor",
  perMinute: 3,
  input: CREATE_SITE_INPUT,
  async run(args, ctx: McpCtx) {
    const input = await validateCreateSiteArgs(args, ctx);
    return startJob(CREATE_SITE_JOB, input, ctx, runCreateSite);
  },
});

export const CREATE_TOOLS: readonly ToolRegistrar[] = [createSite];
