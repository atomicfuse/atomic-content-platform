// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

import {
  startJob,
  getMcpJob,
  listJobs,
  resumeJob,
  registerJobKind,
  resetJobsForTests,
  HEARTBEAT_MS,
  STALE_AFTER_MS,
  JOB_FAILED_MESSAGE,
  PROGRESS_NOT_SAVED_MESSAGE,
  type JobHandle,
} from "../jobs";
import { UserError, type McpCtx } from "../define-tool";
import { resetMcpIndexesForTests } from "../collections";

const OWNER: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const OTHER: McpCtx = { email: "lead@atomiclabs.io", role: "editor" };
const ADMIN: McpCtx = { email: "boss@example.com", role: "admin" };

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function jobDoc(id: string): Record<string, unknown> {
  const d = fake.cols.get("mcp_jobs")!.docs.find((x) => x._id === id);
  if (!d) throw new Error(`no doc ${id}`);
  return d;
}

async function waitForStatus(id: string, status: string, ctx: McpCtx = OWNER): Promise<void> {
  await vi.waitFor(async () => expect((await getMcpJob(id, ctx)).status).toBe(status));
}

describe("MCP jobs", () => {
  beforeEach(() => {
    fake.cols.clear();
    resetMcpIndexesForTests();
    resetJobsForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("startJob returns before run finishes, and the job ends done with its result", async () => {
    const gate = deferred();
    let finished = false;
    const { job_id } = await startJob("demo", { slug: "wagnotes" }, OWNER, async (job: JobHandle<{ slug: string }>) => {
      const made = await job.step("create", async () => `made ${job.input.slug}`);
      await gate.promise;
      finished = true;
      return { site: made };
    });

    expect(job_id).toMatch(/^mcpjob_[0-9a-f]{16}$/);
    expect(finished).toBe(false);
    const running = await getMcpJob(job_id, OWNER);
    expect(running.status).toBe("running");
    expect(running.kind).toBe("demo");
    expect(running.owner).toBe(OWNER.email);

    gate.resolve();
    await waitForStatus(job_id, "done");
    const view = await getMcpJob(job_id, OWNER);
    expect(view.result).toEqual({ site: "made wagnotes" });
    expect(view.steps).toEqual([expect.objectContaining({ name: "create", status: "done" })]);
    expect(view.finished_at).toBeInstanceOf(Date);
    expect(jobDoc(job_id).finished_at).toBeInstanceOf(Date);
  });

  it("indexes mcp_jobs (owner/created_at, status, 30-day TTL on finished_at) and mcp_locks (TTL)", async () => {
    await startJob("demo", {}, OWNER, async () => null);
    const jobIdx = fake.cols.get("mcp_jobs")!.indexes;
    expect(jobIdx).toContainEqual({ spec: { owner: 1, created_at: -1 }, opts: undefined });
    expect(jobIdx).toContainEqual({ spec: { status: 1 }, opts: undefined });
    expect(jobIdx).toContainEqual({ spec: { finished_at: 1 }, opts: { expireAfterSeconds: 30 * 24 * 3600 } });
    expect(fake.cols.get("mcp_locks")!.indexes).toContainEqual({
      spec: { expires_at: 1 },
      opts: { expireAfterSeconds: 0 },
    });
  });

  it("a throwing step fails the job with its message, and later steps don't run", async () => {
    let laterRan = false;
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      await job.step("one", async () => 1);
      await job.step("two", async () => {
        throw new UserError("GitHub said no");
      });
      await job.step("three", async () => {
        laterRan = true;
      });
      return "unreachable";
    });

    await waitForStatus(job_id, "failed");
    const view = await getMcpJob(job_id, OWNER);
    expect(view.error).toBe("GitHub said no");
    expect(laterRan).toBe(false);
    expect(view.steps.map((s) => [s.name, s.status])).toEqual([
      ["one", "done"],
      ["two", "failed"],
    ]);
    expect(view.steps[1]!.detail).toBe("GitHub said no");
  });

  it("an unexpected error in a step is logged, and the person sees only generic messages", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("ECONNRESET api.github.com token=abc");
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      await job.step("one", async () => 1);
      await job.step("two", async () => {
        throw boom;
      });
      return "unreachable";
    });
    await waitForStatus(job_id, "failed");
    const view = await getMcpJob(job_id, OWNER);
    expect(view.error).toBe(JOB_FAILED_MESSAGE);
    expect(view.steps[1]).toMatchObject({ name: "two", status: "failed", detail: "Step two failed unexpectedly; it has been logged." });
    expect(JSON.stringify(jobDoc(job_id))).not.toContain("ECONNRESET");
    // Logged once, raw.
    expect(logSpy.mock.calls.filter((c) => c[0] === "[mcp-job]")).toEqual([["[mcp-job]", job_id, boom]]);
  });

  it("an unexpected error outside any step is logged and shown generically; a UserError shows as is", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const plain = await startJob("demo", {}, OWNER, async () => {
      throw new Error("plain failure");
    });
    const user = await startJob("demo2", {}, OWNER, async () => {
      throw new UserError("No zone called example.com");
    });
    await waitForStatus(plain.job_id, "failed");
    await waitForStatus(user.job_id, "failed");
    expect((await getMcpJob(plain.job_id, OWNER)).error).toBe(JOB_FAILED_MESSAGE);
    expect((await getMcpJob(user.job_id, OWNER)).error).toBe("No zone called example.com");
    const logged = logSpy.mock.calls.filter((c) => c[0] === "[mcp-job]");
    expect(logged).toHaveLength(1);
    expect(logged[0]![1]).toBe(plain.job_id);
  });

  it("a stale heartbeat reads as interrupted; resumeJob skips done steps and finishes", async () => {
    let creates = 0;
    const firstRunHang = deferred();
    let runNo = 0;
    const runner = async (job: JobHandle<{ slug: string }>): Promise<unknown> => {
      runNo += 1;
      const thisRun = runNo;
      const site = await job.step("create", async () => {
        creates += 1;
        return { slug: job.input.slug };
      });
      await job.step("wait", async () => {
        // The first run hangs here, as if its replica died mid-step.
        if (thisRun === 1) await firstRunHang.promise;
      });
      await job.step("finish", async () => "ok");
      return { site: site.slug, run: thisRun };
    };

    const { job_id } = await startJob("create_site", { slug: "wagnotes" }, OWNER, runner);
    await vi.waitFor(() => {
      const steps = jobDoc(job_id).steps as Array<{ name: string; status: string }>;
      expect(steps.map((s) => s.status)).toEqual(["done", "running"]);
    });

    // A fresh heartbeat is still running, and can't be resumed.
    expect((await getMcpJob(job_id, OWNER)).status).toBe("running");
    await expect(resumeJob(job_id, OWNER)).rejects.toBeInstanceOf(UserError);

    // The replica died 3 minutes ago.
    jobDoc(job_id).heartbeat_at = new Date(Date.now() - STALE_AFTER_MS - 60_000);
    expect((await getMcpJob(job_id, OWNER)).status).toBe("interrupted");
    expect((await listJobs(OWNER, 20))[0]!.status).toBe("interrupted");

    // After a restart the tools module registers the kind again.
    resetJobsForTests();
    registerJobKind("create_site", runner);

    expect(await resumeJob(job_id, OWNER)).toEqual({ job_id });
    await waitForStatus(job_id, "done");
    const view = await getMcpJob(job_id, OWNER);
    expect(creates).toBe(1);
    expect(view.result).toEqual({ site: "wagnotes", run: 2 });
    expect(view.steps.map((s) => [s.name, s.status])).toEqual([
      ["create", "done"],
      ["wait", "done"],
      ["finish", "done"],
    ]);

    // The old run wakes up later: it must not overwrite the resumed run's work.
    firstRunHang.resolve();
    await new Promise((r) => setTimeout(r, 20));
    const after = await getMcpJob(job_id, OWNER);
    expect(after.status).toBe("done");
    expect(after.result).toEqual({ site: "wagnotes", run: 2 });
  });

  it("an interrupted job can be resumed by an admin but not by another editor", async () => {
    const hang = deferred();
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      await job.step("a", async () => hang.promise);
      return "done";
    });
    await vi.waitFor(() => expect(jobDoc(job_id).steps).toHaveLength(1));
    jobDoc(job_id).heartbeat_at = new Date(Date.now() - STALE_AFTER_MS - 1_000);
    await expect(resumeJob(job_id, OTHER)).rejects.toThrow(`No job called ${job_id}`);
    expect(await resumeJob(job_id, ADMIN)).toEqual({ job_id });
    hang.resolve();
    await waitForStatus(job_id, "done");
  });

  it("refuses to resume a finished job or an unknown id", async () => {
    const { job_id } = await startJob("demo", {}, OWNER, async () => "x");
    await waitForStatus(job_id, "done");
    await expect(resumeJob(job_id, OWNER)).rejects.toBeInstanceOf(UserError);
    await expect(resumeJob("mcpjob_0000000000000000", OWNER)).rejects.toThrow(
      "No job called mcpjob_0000000000000000",
    );
  });

  it("waitForConfirm stops at waiting_confirm with a summary; resume needs the owner's valid token", async () => {
    let creates = 0;
    let attached = false;
    const { job_id } = await startJob("launch_site", { slug: "wagnotes" }, OWNER, async (job) => {
      await job.step("create", async () => {
        creates += 1;
      });
      await job.step("confirm_go_live", () => job.waitForConfirm({ site: "wagnotes", domain: "wagnotes.com" }));
      await job.step("attach", async () => {
        attached = true;
      });
      return { live: true };
    });

    await waitForStatus(job_id, "waiting_confirm");
    const view = await getMcpJob(job_id, OWNER);
    expect(view.summary).toEqual({ site: "wagnotes", domain: "wagnotes.com" });
    expect(view.confirm_token).toMatch(/^atl_cf_/);
    expect(attached).toBe(false);
    // The raw token is never stored on the job.
    expect(JSON.stringify(jobDoc(job_id))).not.toContain(view.confirm_token!);

    // Only the owner sees a token; an admin sees the job without one.
    const adminView = await getMcpJob(job_id, ADMIN);
    expect(adminView.status).toBe("waiting_confirm");
    expect(adminView.confirm_token).toBeUndefined();
    await expect(getMcpJob(job_id, OTHER)).rejects.toThrow(`No job called ${job_id}`);

    await expect(resumeJob(job_id, OWNER)).rejects.toBeInstanceOf(UserError);
    await expect(resumeJob(job_id, OWNER, "atl_cf_bogus")).rejects.toBeInstanceOf(UserError);
    // The admin can't use the owner's token.
    await expect(resumeJob(job_id, ADMIN, view.confirm_token)).rejects.toBeInstanceOf(UserError);
    expect((await getMcpJob(job_id, OWNER)).status).toBe("waiting_confirm");

    const token = (await getMcpJob(job_id, OWNER)).confirm_token!;
    expect(await resumeJob(job_id, OWNER, token)).toEqual({ job_id });
    await waitForStatus(job_id, "done");
    const done = await getMcpJob(job_id, OWNER);
    expect(attached).toBe(true);
    expect(creates).toBe(1);
    expect(done.result).toEqual({ live: true });
    expect(done.steps.map((s) => [s.name, s.status])).toEqual([
      ["create", "done"],
      ["confirm_go_live", "done"],
      ["attach", "done"],
    ]);
    // Single use.
    await expect(resumeJob(job_id, OWNER, token)).rejects.toBeInstanceOf(UserError);
  });

  it("a token minted before a resume can't confirm after it (tokens are bound to the run)", async () => {
    const { job_id } = await startJob("launch_site", {}, OWNER, async (job) => {
      await job.step("coverage", () => job.waitForConfirm("2 topics are short"));
      await job.step("confirm_go_live", () => job.waitForConfirm("go live?"));
      return "live";
    });
    await waitForStatus(job_id, "waiting_confirm");
    const first = (await getMcpJob(job_id, OWNER)).confirm_token!;
    const spare = (await getMcpJob(job_id, OWNER)).confirm_token!;
    expect(spare).not.toBe(first);

    const runBefore = jobDoc(job_id).run_id;
    await resumeJob(job_id, OWNER, first);
    expect(jobDoc(job_id).run_id).not.toBe(runBefore);
    await vi.waitFor(async () => expect((await getMcpJob(job_id, OWNER)).summary).toBe("go live?"));
    expect((await getMcpJob(job_id, OWNER)).status).toBe("waiting_confirm");
    await expect(resumeJob(job_id, OWNER, spare)).rejects.toBeInstanceOf(UserError);

    await resumeJob(job_id, OWNER, (await getMcpJob(job_id, OWNER)).confirm_token!);
    await waitForStatus(job_id, "done");
  });

  it("waitForConfirm outside a step fails the job (programming error, logged)", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      await job.waitForConfirm("nope");
    });
    await waitForStatus(job_id, "failed");
    expect((await getMcpJob(job_id, OWNER)).error).toBe(JOB_FAILED_MESSAGE);
    const logged = logSpy.mock.calls.find((c) => c[0] === "[mcp-job]");
    expect((logged![2] as Error).message).toMatch(/inside job\.step/);
  });

  it("a runner that catches the confirm signal can't run anything past the gate", async () => {
    let afterRan = false;
    const { job_id } = await startJob("launch_site", {}, OWNER, async (job) => {
      try {
        await job.step("confirm_go_live", () => job.waitForConfirm("go live?"));
      } catch {
        /* a careless runner swallows the signal */
      }
      await job.step("attach", async () => {
        afterRan = true;
      });
      return "live";
    });
    await waitForStatus(job_id, "waiting_confirm");
    await new Promise((r) => setTimeout(r, 20));
    expect(afterRan).toBe(false);
    const view = await getMcpJob(job_id, OWNER);
    expect(view.status).toBe("waiting_confirm");
    expect(view.steps.map((s) => s.name)).toEqual(["confirm_go_live"]);
  });

  it("if the wait can't be recorded the job fails (resumable) instead of hanging as running", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let fail = true;
    const { job_id } = await startJob("launch_site", {}, OWNER, async (job) => {
      await job.step("confirm_go_live", async () => {
        // The waiting_confirm write fails once.
        if (fail) fake.cols.get("mcp_jobs")!.failUpdates = 1;
        fail = false;
        return job.waitForConfirm("go live?");
      });
      return "live";
    });
    await waitForStatus(job_id, "failed");
    expect(await resumeJob(job_id, OWNER)).toEqual({ job_id });
    await waitForStatus(job_id, "waiting_confirm");
  });

  it("a superseded run parked between steps never runs its next step", async () => {
    let creates = 0;
    let nextCalls = 0;
    const park = deferred();
    let runNo = 0;
    const runner = async (job: JobHandle<unknown>): Promise<string> => {
      runNo += 1;
      const thisRun = runNo;
      await job.step("create", async () => {
        creates += 1;
      });
      // Run 1 stalls between steps (e.g. a long GC pause), long enough to look dead.
      if (thisRun === 1) await park.promise;
      await job.step("next", async () => {
        nextCalls += 1;
      });
      return `run ${thisRun}`;
    };
    const { job_id } = await startJob("demo", {}, OWNER, runner);
    await vi.waitFor(() => expect((jobDoc(job_id).steps as unknown[]).length).toBe(1));
    await vi.waitFor(() => expect((jobDoc(job_id).steps as Array<{ status: string }>)[0]!.status).toBe("done"));
    jobDoc(job_id).heartbeat_at = new Date(Date.now() - STALE_AFTER_MS - 1_000);

    await resumeJob(job_id, OWNER);
    await waitForStatus(job_id, "done");
    expect(nextCalls).toBe(1);

    park.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(nextCalls).toBe(1);
    expect(creates).toBe(1);
    expect((await getMcpJob(job_id, OWNER)).result).toBe("run 2");
  });

  it("a failed job resumes from the failed step; finished steps are skipped", async () => {
    let creates = 0;
    let attachTries = 0;
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      await job.step("create", async () => {
        creates += 1;
        return { slug: "wagnotes" };
      });
      await job.step("attach", async () => {
        attachTries += 1;
        if (attachTries === 1) throw new UserError("Cloudflare is busy, try again");
      });
      return "ok";
    });
    await waitForStatus(job_id, "failed");
    expect((await getMcpJob(job_id, OWNER)).error).toBe("Cloudflare is busy, try again");
    await expect(resumeJob(job_id, OTHER)).rejects.toThrow(`No job called ${job_id}`);

    expect(await resumeJob(job_id, OWNER)).toEqual({ job_id });
    await waitForStatus(job_id, "done");
    const view = await getMcpJob(job_id, OWNER);
    expect(creates).toBe(1);
    expect(attachTries).toBe(2);
    expect(view.error).toBeUndefined();
    expect(view.finished_at).toBeInstanceOf(Date);
    expect(view.steps.map((s) => [s.name, s.status])).toEqual([
      ["create", "done"],
      ["attach", "done"],
    ]);
  });

  it("a write failure right after a step succeeds is retried, and the step stays done", async () => {
    let creates = 0;
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      await job.step("create", async () => {
        creates += 1;
        // The next two writes (the step's success) fail, then Mongo is back.
        fake.cols.get("mcp_jobs")!.failUpdates = 2;
      });
      return "ok";
    });
    await waitForStatus(job_id, "done");
    expect(creates).toBe(1);
    expect((await getMcpJob(job_id, OWNER)).steps).toEqual([expect.objectContaining({ name: "create", status: "done" })]);
  });

  it("if a finished step can't be saved after retries, the job fails generically and resumes past it", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let creates = 0;
    const runner = async (job: JobHandle<unknown>): Promise<string> => {
      await job.step("create", async () => {
        creates += 1;
        // 1 + 3 retries of the success write all fail.
        if (creates === 1) fake.cols.get("mcp_jobs")!.failUpdates = 4;
        return { slug: "wagnotes" };
      });
      await job.step("finish", async () => "ok");
      return "ok";
    };
    const { job_id } = await startJob("demo", {}, OWNER, runner);
    await waitForStatus(job_id, "failed");
    const failed = await getMcpJob(job_id, OWNER);
    expect(failed.error).toBe(PROGRESS_NOT_SAVED_MESSAGE);
    // The step worked, so it is recorded as done (by the job's final write), not failed.
    expect(failed.steps).toEqual([expect.objectContaining({ name: "create", status: "done" })]);
    expect(logSpy.mock.calls.some((c) => c[0] === "[mcp-job]" && c[1] === job_id)).toBe(true);

    await resumeJob(job_id, OWNER);
    await waitForStatus(job_id, "done");
    expect(creates).toBe(1);
  });

  it("a step can mark itself skipped with a note, and log lines are kept", async () => {
    let previewChecks = 0;
    const { job_id } = await startJob("demo", {}, OWNER, async (job) => {
      job.log("starting");
      await job.step("wait_preview", async (s) => {
        previewChecks += 1;
        s.skip("preview still syncing");
      });
      job.log("done waiting");
      return "ok";
    });
    await waitForStatus(job_id, "done");
    const view = await getMcpJob(job_id, OWNER);
    expect(view.steps).toEqual([
      expect.objectContaining({ name: "wait_preview", status: "skipped", detail: "preview still syncing" }),
    ]);
    expect(view.logs).toEqual(["starting", "done waiting"]);
    expect(previewChecks).toBe(1);
  });

  it("non-admins see only their own jobs; listJobs lists the caller's jobs newest first", async () => {
    const a = await startJob("demo", { n: 1 }, OWNER, async () => 1);
    await new Promise((r) => setTimeout(r, 5));
    const b = await startJob("demo", { n: 2 }, OWNER, async () => 2);
    const c = await startJob("demo", { n: 3 }, OTHER, async () => 3);

    await expect(getMcpJob(c.job_id, OWNER)).rejects.toThrow(`No job called ${c.job_id}`);
    expect((await getMcpJob(c.job_id, ADMIN)).owner).toBe(OTHER.email);
    await expect(getMcpJob("mcpjob_ffffffffffffffff", OWNER)).rejects.toBeInstanceOf(UserError);

    const mine = await listJobs(OWNER, 20);
    expect(mine.map((j) => j.job_id)).toEqual([b.job_id, a.job_id]);
    expect(mine.every((j) => j.confirm_token === undefined)).toBe(true);
    expect(await listJobs(OWNER, 1)).toHaveLength(1);
  });

  it("the heartbeat timer is unref'd, so it never keeps the process alive", async () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    const gate = deferred();
    const { job_id } = await startJob("demo", {}, OWNER, async () => gate.promise);
    expect(spy).toHaveBeenCalledWith(expect.any(Function), HEARTBEAT_MS);
    const timer = spy.mock.results[0]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    gate.resolve();
    await waitForStatus(job_id, "done");
  });

  it("beats every 10 s while running and stops when the job ends", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const { job_id } = await startJob("demo", {}, OWNER, async () => gate.promise);
    await vi.advanceTimersByTimeAsync(0);
    const first = (jobDoc(job_id).heartbeat_at as Date).getTime();

    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    const second = (jobDoc(job_id).heartbeat_at as Date).getTime();
    expect(second).toBeGreaterThanOrEqual(first + HEARTBEAT_MS);
    expect(HEARTBEAT_MS).toBe(10_000);
    expect(STALE_AFTER_MS).toBe(120_000);

    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(jobDoc(job_id).status).toBe("done");
    const ended = (jobDoc(job_id).heartbeat_at as Date).getTime();
    await vi.advanceTimersByTimeAsync(5 * HEARTBEAT_MS);
    expect((jobDoc(job_id).heartbeat_at as Date).getTime()).toBe(ended);
  });

  it("startJob rejects (no detached crash) when the job can't be recorded", async () => {
    await startJob("demo", {}, OWNER, async () => 1);
    fake.cols.get("mcp_jobs")!.failInsert = true;
    await expect(startJob("demo", {}, OWNER, async () => 1)).rejects.toThrow("mongo down");
  });
});
