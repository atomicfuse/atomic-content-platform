import { randomBytes } from "node:crypto";
import type { Collection, Filter } from "mongodb";
import { roleAtLeast, type Role } from "@/lib/access";
import { getMcpDb, MCP_COLLECTIONS } from "./collections";
import { createConfirm, useConfirm } from "./confirm";
import { UserError, type McpCtx } from "./define-tool";
import { sleep } from "./timing";

/**
 * MCP background jobs: work that takes longer than one MCP request (≤ 50 s),
 * run in-process and tracked in Mongo (`mcp_jobs`) so that any replica can
 * report on them and a job cut off by a restart can be resumed.
 *
 * A job is a runner made of named `step`s. Each step's outcome (and return
 * value) is stored, so a resumed run re-executes the runner from the top and
 * skips every step that already finished. Runners must therefore be
 * deterministic in their step names and must not swallow errors thrown by
 * `step`/`waitForConfirm` (they carry control flow).
 *
 * A failed or interrupted step re-runs IN FULL on resume, side effects
 * included, so every step must be safe to re-run: idempotent, or check current
 * state before acting (e.g. create detects an existing site, attach treats an
 * already-attached domain as done, fill computes the shortfall from current
 * counts).
 */

export type JobStatus = "queued" | "running" | "waiting_confirm" | "done" | "failed" | "interrupted";

export interface JobStep {
  name: string;
  status: "pending" | "running" | "done" | "failed" | "skipped";
  detail?: string;
  at?: Date;
}

/** What the person is asked to confirm: a sentence, or a structured summary. */
export type JobSummary = string | Record<string, unknown>;

/** Passed to a step's function. */
export interface StepControl {
  /** End this step as `skipped` (it still counts as finished on a resume), with an optional note. */
  skip(detail?: string): void;
  /** Attach a short note to this step. */
  note(detail: string): void;
}

export interface JobHandle<I> {
  readonly id: string;
  readonly input: I;
  /** The job's owner. The job always runs on their behalf, also after an admin resumes it. */
  readonly ctx: McpCtx;
  /**
   * Run one named step and record its progress. A step that already finished
   * (`done` or `skipped`) in an earlier run is not run again: its stored value
   * is returned instead, so the value must be plain data (it is kept in Mongo).
   * Step names must be unique within a job.
   *
   * A failed or interrupted step re-runs IN FULL on resume, side effects
   * included, so every step must be safe to re-run: idempotent, or check
   * current state before acting (e.g. create detects an existing site, attach
   * treats an already-attached domain as done, fill computes the shortfall
   * from current counts).
   */
  step<T>(name: string, fn: (s: StepControl) => Promise<T>): Promise<T>;
  /**
   * Stop the job at `waiting_confirm` with `summary`, and end this run. Call it
   * inside its own step, e.g. `await job.step("confirm_go_live", () => job.waitForConfirm(summary))`:
   * when the owner resumes with a valid confirm token that step is marked done,
   * and the re-run skips it and carries on after it.
   */
  waitForConfirm(summary: JobSummary): Promise<never>;
  /** Add a progress line (kept with the job, last 200). */
  log(line: string): void;
}

export interface McpJobView {
  job_id: string;
  kind: string;
  owner: string;
  status: JobStatus;
  /** The step that is running or waiting, if any. */
  current_step: string | null;
  steps: JobStep[];
  logs: string[];
  result?: unknown;
  error?: string;
  summary?: JobSummary;
  /**
   * Only for the owner of a `waiting_confirm` job: pass it to `resumeJob` to confirm.
   * Single use, 10 min, and only for this wait (a resume makes older tokens useless).
   */
  confirm_token?: string;
  created_at: Date;
  heartbeat_at: Date;
  finished_at: Date | null;
}

/** A running job writes `heartbeat_at` this often. */
export const HEARTBEAT_MS = 10_000;
/** A `running` job whose heartbeat is older than this is reported as `interrupted`. */
export const STALE_AFTER_MS = 2 * 60_000;
const MAX_LOG_LINES = 200;
/** A step that succeeded is saved with this many attempts (1 + 3 retries) before the job gives up. */
const SAVE_ATTEMPTS = 4;
const SAVE_RETRY_MS = 100;

/** Shown instead of an unexpected error's own message (same rule as `defineTool`). */
export const JOB_FAILED_MESSAGE = "The job failed unexpectedly; it has been logged.";
export const PROGRESS_NOT_SAVED_MESSAGE =
  "The job couldn't save its progress, so it stopped; it has been logged. Resume it to continue.";
function stepFailedMessage(name: string): string {
  return `Step ${name} failed unexpectedly; it has been logged.`;
}
const JOB_ID = /^mcpjob_[0-9a-f]{16}$/;

interface StoredStep extends JobStep {
  /** The step's return value, handed back when a resumed run skips the step. */
  output?: unknown;
}

interface JobDoc {
  _id: string;
  owner: string;
  owner_role: Role;
  kind: string;
  input: unknown;
  status: JobStatus;
  steps: StoredStep[];
  logs: string[];
  result?: unknown;
  error?: string | null;
  summary?: JobSummary | null;
  /** The step waiting for confirmation. */
  gate?: string | null;
  /** Set by `cancelJob`: who cancelled it, and when. A cancelled job can't be resumed. */
  cancelled_by?: string;
  cancelled_at?: Date;
  /** Changes on every (re)start; writes from an older run no longer match and stop that run. */
  run_id: string;
  created_at: Date;
  heartbeat_at: Date;
  finished_at: Date | null;
}

// The runner is stored type-erased; `registerJobKind` and `startJob` keep their callers typed.
type AnyRunner = (job: JobHandle<unknown>) => Promise<unknown>;

const runners = new Map<string, AnyRunner>();

/**
 * Register the runner for a job kind, so `resumeJob` can find it after a
 * restart. Tool files call this at module load; `startJob` also registers.
 */
export function registerJobKind<I, R>(kind: string, run: (job: JobHandle<I>) => Promise<R>): void {
  runners.set(kind, run as unknown as AnyRunner);
}

/** Test helper: forget the registered runners. */
export function resetJobsForTests(): void {
  runners.clear();
}

// ---------------------------------------------------------------------------
// Control-flow signals (never shown to anyone)
// ---------------------------------------------------------------------------

/** Thrown by `waitForConfirm` to end the run. */
class WaitingForConfirm extends Error {}
/** Thrown when another run has taken the job over (it was resumed elsewhere). */
class Superseded extends Error {}
/** Thrown when a finished step's outcome couldn't be saved; `cause` is the last write error. */
class ProgressNotSaved extends Error {}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function newRunId(): string {
  return randomBytes(8).toString("hex");
}

function confirmToolFor(kind: string): string {
  return `job:${kind}`;
}

/** A confirm token covers one wait of one run: resuming changes `run_id`, so older tokens stop matching. */
function confirmInput(doc: { _id: string; run_id: string }): { job_id: string; run_id: string } {
  return { job_id: doc._id, run_id: doc.run_id };
}

async function jobsCollection(): Promise<Collection<JobDoc>> {
  const db = await getMcpDb();
  return db.collection<JobDoc>(MCP_COLLECTIONS.jobs);
}

function unrefTimer(t: ReturnType<typeof setInterval>): void {
  if (typeof t === "object" && t !== null && "unref" in t) t.unref();
}

// ---------------------------------------------------------------------------
// One run of a job
// ---------------------------------------------------------------------------

class JobRun {
  readonly id: string;
  readonly kind: string;
  readonly owner: McpCtx;
  readonly input: unknown;
  private readonly runId: string;
  private readonly steps: StoredStep[];
  private readonly logs: string[];
  private currentStep: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Serialises writes, so a slower old write never lands after a newer one. */
  private chain: Promise<void> = Promise.resolve();
  /** Errors already sent to the log, so one error isn't logged twice (step, then job). */
  private readonly logged = new Set<unknown>();
  superseded = false;
  waiting = false;

  constructor(doc: JobDoc) {
    this.id = doc._id;
    this.kind = doc.kind;
    this.owner = { email: doc.owner, role: doc.owner_role };
    this.input = doc.input;
    this.runId = doc.run_id;
    this.steps = structuredClone(doc.steps ?? []);
    this.logs = [...(doc.logs ?? [])];
  }

  /** Write the steps, logs and a fresh heartbeat, plus `extra`, if this run still owns the job. */
  persist(extra: Partial<JobDoc> = {}): Promise<void> {
    const write = this.chain.then(async () => {
      if (this.superseded) return;
      const col = await jobsCollection();
      const res = await col.updateOne(
        { _id: this.id, run_id: this.runId },
        { $set: { steps: this.steps, logs: this.logs, heartbeat_at: new Date(), ...extra } },
      );
      if (res.matchedCount === 0) this.superseded = true;
    });
    this.chain = write.catch(() => undefined);
    return write;
  }

  startHeartbeat(): void {
    this.timer = setInterval(() => {
      void this.beat().catch((err: unknown) => {
        console.error("[mcp-job] heartbeat failed:", this.id, messageOf(err));
      });
    }, HEARTBEAT_MS);
    unrefTimer(this.timer);
  }

  stopHeartbeat(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Log an unexpected error once, with its raw detail (never shown to the person). */
  logError(err: unknown): void {
    if (this.logged.has(err)) return;
    this.logged.add(err);
    console.error("[mcp-job]", this.id, err);
  }

  private async beat(): Promise<void> {
    if (this.superseded) return;
    const col = await jobsCollection();
    // Matched by run only: a beat landing just after the job stopped is harmless.
    const res = await col.updateOne(
      { _id: this.id, run_id: this.runId },
      { $set: { heartbeat_at: new Date() } },
    );
    if (res.matchedCount === 0) {
      this.superseded = true;
      this.stopHeartbeat();
    }
  }

  /** Save a finished step, retrying, so a blip doesn't turn a step that worked into a failure. */
  private async saveFinishedStep(): Promise<void> {
    let last: unknown;
    for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
      try {
        await this.persist();
        return;
      } catch (err) {
        last = err;
        if (attempt < SAVE_ATTEMPTS) await sleep(SAVE_RETRY_MS * attempt);
      }
    }
    throw new ProgressNotSaved("progress not saved", { cause: last });
  }

  async step<T>(name: string, fn: (s: StepControl) => Promise<T>): Promise<T> {
    if (this.superseded) throw new Superseded();
    // A runner that caught the confirm signal must not run anything past the gate.
    if (this.waiting) throw new WaitingForConfirm();
    const existing = this.steps.find((s) => s.name === name);
    if (existing && (existing.status === "done" || existing.status === "skipped")) {
      return existing.output as T;
    }

    const entry: StoredStep = existing ?? { name, status: "running" };
    if (!existing) this.steps.push(entry);
    entry.status = "running";
    entry.at = new Date();
    delete entry.detail;
    delete entry.output;
    await this.persist();
    // Another replica resumed the job while this run was between steps.
    if (this.superseded) throw new Superseded();

    let skipped = false;
    let detail: string | undefined;
    const control: StepControl = {
      skip: (d?: string): void => {
        skipped = true;
        if (d !== undefined) detail = d;
      },
      note: (d: string): void => {
        detail = d;
      },
    };

    const outer = this.currentStep;
    this.currentStep = name;
    try {
      const value = await fn(control);
      entry.status = skipped ? "skipped" : "done";
      entry.at = new Date();
      if (detail !== undefined) entry.detail = detail;
      if (value !== undefined) entry.output = value;
      await this.saveFinishedStep();
      if (this.superseded) throw new Superseded();
      return value;
    } catch (err) {
      // ProgressNotSaved: the step itself worked and stays `done` in memory (the final write carries it).
      if (err instanceof WaitingForConfirm || err instanceof Superseded || err instanceof ProgressNotSaved) throw err;
      entry.status = "failed";
      if (err instanceof UserError) {
        entry.detail = err.message;
      } else {
        entry.detail = stepFailedMessage(name);
        this.logError(err);
      }
      entry.at = new Date();
      // The job's final `failed` write carries this too, so a failed write here is not fatal.
      await this.persist().catch(() => undefined);
      throw err;
    } finally {
      this.currentStep = outer;
    }
  }

  async waitForConfirm(summary: JobSummary): Promise<never> {
    const gate = this.currentStep;
    if (gate === null) {
      throw new Error("waitForConfirm must be called inside job.step(...)");
    }
    const entry = this.steps.find((s) => s.name === gate);
    if (entry) {
      entry.status = "pending";
      entry.detail = "waiting for confirmation";
      entry.at = new Date();
    }
    await this.persist({ status: "waiting_confirm", summary, gate });
    // Only once the wait is recorded: until then this run is still running (and beating).
    this.waiting = true;
    this.stopHeartbeat();
    throw new WaitingForConfirm();
  }

  log(line: string): void {
    this.logs.push(line);
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    void this.persist().catch((err: unknown) => {
      console.error("[mcp-job] log write failed:", this.id, messageOf(err));
    });
  }

  handle(): JobHandle<unknown> {
    return {
      id: this.id,
      input: this.input,
      ctx: this.owner,
      step: <T>(name: string, fn: (s: StepControl) => Promise<T>): Promise<T> => this.step(name, fn),
      waitForConfirm: (summary: JobSummary): Promise<never> => this.waitForConfirm(summary),
      log: (line: string): void => this.log(line),
    };
  }
}

async function execute(run: JobRun, runner: AnyRunner): Promise<void> {
  run.startHeartbeat();
  try {
    const result = await runner(run.handle());
    run.stopHeartbeat();
    // A runner that caught the confirm signal itself must still stop at the confirmation.
    if (run.waiting || run.superseded) return;
    await run.persist({ status: "done", result: result ?? null, finished_at: new Date() });
  } catch (err) {
    run.stopHeartbeat();
    if (err instanceof WaitingForConfirm || err instanceof Superseded || run.waiting || run.superseded) return;
    let error: string;
    if (err instanceof UserError) {
      error = err.message;
    } else if (err instanceof ProgressNotSaved) {
      error = PROGRESS_NOT_SAVED_MESSAGE;
      run.logError(err.cause);
    } else {
      error = JOB_FAILED_MESSAGE;
      run.logError(err);
    }
    await run.persist({ status: "failed", error, finished_at: new Date() });
  }
}

/** Run detached: never throws into the request that started it. */
function launch(doc: JobDoc, runner: AnyRunner): void {
  const run = new JobRun(doc);
  void execute(run, runner).catch((err: unknown) => {
    console.error("[mcp-job] could not record the end of", doc.kind, doc._id, messageOf(err));
  });
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Create the job, start `run` in the background, and return its id at once. */
export async function startJob<I, R>(
  kind: string,
  input: I,
  ctx: McpCtx,
  run: (job: JobHandle<I>) => Promise<R>,
): Promise<{ job_id: string }> {
  registerJobKind(kind, run);
  const now = new Date();
  const doc: JobDoc = {
    _id: `mcpjob_${randomBytes(8).toString("hex")}`,
    owner: ctx.email,
    owner_role: ctx.role,
    kind,
    input,
    status: "running",
    steps: [],
    logs: [],
    run_id: newRunId(),
    created_at: now,
    heartbeat_at: now,
    finished_at: null,
  };
  const col = await jobsCollection();
  await col.insertOne(doc);
  launch(doc, run as unknown as AnyRunner);
  return { job_id: doc._id };
}

/**
 * A stored job's status as everyone should see it: a `running` job whose
 * heartbeat is older than STALE_AFTER_MS is `interrupted` (that status is never
 * stored). Exported so other modules apply the same staleness rule.
 */
export function effectiveJobStatus(
  doc: { status: JobStatus; heartbeat_at: Date },
  now: number = Date.now(),
): JobStatus {
  if (doc.status === "running" && now - doc.heartbeat_at.getTime() > STALE_AFTER_MS) return "interrupted";
  return doc.status;
}

function toView(doc: JobDoc): McpJobView {
  const steps: JobStep[] = (doc.steps ?? []).map((s) => ({
    name: s.name,
    status: s.status,
    ...(s.detail !== undefined ? { detail: s.detail } : {}),
    ...(s.at !== undefined ? { at: s.at } : {}),
  }));
  const current = [...steps].reverse().find((s) => s.status === "running" || s.status === "pending");
  return {
    job_id: doc._id,
    kind: doc.kind,
    owner: doc.owner,
    status: effectiveJobStatus(doc),
    current_step: current?.name ?? null,
    steps,
    logs: doc.logs ?? [],
    ...(doc.result !== undefined && doc.result !== null ? { result: doc.result } : {}),
    ...(doc.error !== undefined && doc.error !== null ? { error: doc.error } : {}),
    ...(doc.summary !== undefined && doc.summary !== null ? { summary: doc.summary } : {}),
    created_at: doc.created_at,
    heartbeat_at: doc.heartbeat_at,
    finished_at: doc.finished_at ?? null,
  };
}

/** The job, if the caller may see it (its owner, or an admin). Otherwise "No job called …". */
async function loadVisible(id: string, ctx: McpCtx): Promise<JobDoc> {
  const notFound = new UserError(`No job called ${id}`);
  if (!JOB_ID.test(id)) throw notFound;
  const col = await jobsCollection();
  const doc = await col.findOne({ _id: id });
  if (!doc) throw notFound;
  if (doc.owner !== ctx.email && !roleAtLeast(ctx.role, "admin")) throw notFound;
  return doc;
}

/**
 * One job. Non-admins only see their own. A `waiting_confirm` job viewed by its
 * owner carries a fresh `confirm_token` (the raw token is never stored).
 */
export async function getMcpJob(id: string, ctx: McpCtx): Promise<McpJobView> {
  const doc = await loadVisible(id, ctx);
  const view = toView(doc);
  if (view.status === "waiting_confirm" && doc.owner === ctx.email) {
    view.confirm_token = await createConfirm(doc.owner, confirmToolFor(doc.kind), confirmInput(doc));
  }
  return view;
}

/** The caller's own jobs, newest first (no confirm tokens; `getMcpJob` gives those). */
export async function listJobs(ctx: McpCtx, limit: number): Promise<McpJobView[]> {
  // Mongo's limit(0) means unlimited, so clamp to 1..100.
  const clamped = Math.min(100, Math.max(1, Math.trunc(limit)));
  const col = await jobsCollection();
  const docs = await col.find({ owner: ctx.email }).sort({ created_at: -1 }).limit(clamped).toArray();
  return docs.map(toView);
}

/**
 * Start a job again from its last finished step: an `interrupted` or `failed`
 * job (owner or admin), or a `waiting_confirm` job with the owner's valid
 * confirm token. Finished steps are skipped; a failed step runs again.
 */
export async function resumeJob(id: string, ctx: McpCtx, confirmToken?: string): Promise<{ job_id: string }> {
  const doc = await loadVisible(id, ctx);
  const runner = runners.get(doc.kind);
  if (!runner) throw new Error(`No runner registered for MCP job kind "${doc.kind}"`);

  const now = new Date();
  const status = effectiveJobStatus(doc, now.getTime());
  const steps = structuredClone(doc.steps ?? []);
  let filter: Filter<JobDoc>;

  if (status === "interrupted") {
    // `interrupted` is never stored: it is a `running` job whose heartbeat went stale.
    filter = {
      _id: id,
      status: "running",
      run_id: doc.run_id,
      heartbeat_at: { $lt: new Date(now.getTime() - STALE_AFTER_MS) },
    };
  } else if (status === "failed") {
    if (doc.cancelled_by) throw new UserError(`Job ${id} was cancelled, so it can't be resumed. Start a new one.`);
    filter = { _id: id, status: "failed", run_id: doc.run_id };
  } else if (status === "waiting_confirm") {
    if (!confirmToken) {
      throw new UserError(
        "This job is waiting for confirmation. Show the person its summary, then resume it with the confirm_token from get_job.",
      );
    }
    const ok = await useConfirm(confirmToken, ctx.email, confirmToolFor(doc.kind), confirmInput(doc));
    if (!ok) {
      throw new UserError(
        "That confirm_token isn't valid for this job (only its owner can confirm; tokens are single use and last 10 minutes). Call get_job for a fresh one.",
      );
    }
    const gate = steps.find((s) => s.name === doc.gate);
    if (gate) {
      gate.status = "done";
      gate.detail = `confirmed by ${ctx.email}`;
      gate.at = now;
    }
    filter = { _id: id, status: "waiting_confirm", run_id: doc.run_id };
  } else {
    throw new UserError(
      `Job ${id} is ${status}. Only an interrupted or failed job, or one waiting for confirmation, can be resumed.`,
    );
  }

  const col = await jobsCollection();
  const updated = await col.findOneAndUpdate(
    filter,
    {
      $set: {
        status: "running",
        run_id: newRunId(),
        heartbeat_at: now,
        steps,
        summary: null,
        gate: null,
        error: null,
        finished_at: null,
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw new UserError(`Job ${id} was just resumed or changed by someone else; check get_job.`);
  launch(updated, runner);
  return { job_id: id };
}

/** The error of a cancelled job. */
export function cancelledMessage(email: string): string {
  return `Cancelled by ${email}.`;
}

/**
 * Stop a job for good: one `waiting_confirm` or `interrupted` (owner or
 * admin, as `getMcpJob`). It ends `failed` with "Cancelled by <email>.", records
 * `cancelled_by`/`cancelled_at` (which `resumeJob` refuses on), and marks the step
 * that was running or waiting `failed` ("cancelled"). It then no longer holds its
 * slug or domain against new jobs. The update is claimed on the job's `run_id`
 * (as `resumeJob`), and a new `run_id` is set, so a run still going on another
 * replica can't write over the cancellation.
 */
export async function cancelJob(id: string, ctx: McpCtx): Promise<{ job_id: string; status: "failed" }> {
  const doc = await loadVisible(id, ctx);
  const now = new Date();
  const status = effectiveJobStatus(doc, now.getTime());
  let filter: Filter<JobDoc>;
  if (status === "waiting_confirm") {
    filter = { _id: id, status: "waiting_confirm", run_id: doc.run_id };
  } else if (status === "interrupted") {
    filter = {
      _id: id,
      status: "running",
      run_id: doc.run_id,
      heartbeat_at: { $lt: new Date(now.getTime() - STALE_AFTER_MS) },
    };
  } else {
    throw new UserError(
      `Job ${id} is ${status}. Only a job waiting for confirmation, or an interrupted one, can be cancelled.`,
    );
  }
  const steps = structuredClone(doc.steps ?? []);
  for (const step of steps) {
    if (step.status === "running" || step.status === "pending") {
      step.status = "failed";
      step.detail = "cancelled";
      step.at = now;
    }
  }
  const col = await jobsCollection();
  const updated = await col.findOneAndUpdate(
    filter,
    {
      $set: {
        status: "failed",
        error: cancelledMessage(ctx.email),
        cancelled_by: ctx.email,
        cancelled_at: now,
        steps,
        run_id: newRunId(),
        summary: null,
        gate: null,
        finished_at: now,
      },
    },
    { returnDocument: "after" },
  );
  if (!updated) throw new UserError(`Job ${id} was just resumed or changed by someone else; check get_job.`);
  return { job_id: id, status: "failed" };
}
