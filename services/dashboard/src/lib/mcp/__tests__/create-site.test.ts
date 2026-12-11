// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("@/lib/mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));
vi.mock("../audit", () => ({
  writeAudit: vi.fn(async () => undefined),
  listAudit: vi.fn(async () => []),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

interface IndexEntry {
  domain: string;
  status: string;
  staging_branch?: string | null;
  preview_url?: string | null;
  custom_domain?: string | null;
}
let index: { sites: IndexEntry[]; deleted?: IndexEntry[] } = { sites: [] };
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(async (): Promise<unknown> => index),
}));

vi.mock("@/lib/reference-data", () => ({
  getVerticals: vi.fn(async () => [
    { id: "v-pets", name: "Pets", iab_code: "IAB16" },
    { id: "v-food", name: "Food & Drink", iab_code: "IAB8" },
  ]),
}));
vi.mock("@/lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github")>()),
  listNetworkDirectory: vi.fn(async () => [
    { type: "file", name: "taboola.yaml" },
    { type: "file", name: "ngc.yaml" },
    { type: "dir", name: "archive" },
  ]),
}));

// The real buildWizardForm, a mocked createSiteCore (no GitHub, R2 or AI).
vi.mock("@/lib/site-create", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/site-create")>();
  return { ...actual, createSiteCore: vi.fn() };
});

import { createSiteCore } from "@/lib/site-create";
import { CREATE_TOOLS, PREVIEW_SYNCING_NOTE } from "../tools/create";
import { SITE_CREATE_LOCK_WAIT_MS as LOCK_WAIT_MS } from "../lock-names";
import { getMcpJob, resumeJob, type McpJobView } from "../jobs";
import { LOCK_BUSY_MESSAGE } from "../locks";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import type { McpCtx } from "../define-tool";
import type { WizardFormData } from "@/types/dashboard";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };
const WEEKDAYS_MON_FRI = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

const createMock = vi.mocked(createSiteCore);
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

function previewUrl(slug: string): string {
  return `https://staging.example.workers.dev/?_atl_site=${slug}`;
}

function topics(n: number): Array<{ name: string; filter: { category_ids: string[]; tag_ids: string[] } | null }> {
  return Array.from({ length: n }, (_, i) => ({
    name: `Topic ${i + 1}`,
    filter: i === 0 ? null : { category_ids: [`c${i}`], tag_ids: [`t${i}`] },
  }));
}

function args(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { slug: "wagnotes", site_name: "Wag Notes", vertical: "Pets", topics: topics(5), ...overrides };
}

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of CREATE_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call(
  client: Client,
  a: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data: { job_id?: string } }> {
  const res = (await client.callTool({ name: "create_site", arguments: a })) as CallToolResult;
  const first = res.content[0];
  const text = first && first.type === "text" ? first.text : "";
  let data: { job_id?: string } = {};
  try {
    data = JSON.parse(text) as { job_id?: string };
  } catch {
    /* error text */
  }
  return { isError: res.isError === true, text, data };
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function response(status: number): Response {
  return new Response(null, { status });
}

function job(id: string): Promise<McpJobView> {
  return getMcpJob(id, editor);
}

/** A create_site job cut off inside `create` (stale heartbeat), ready for resumeJob. */
function seedInterruptedJob(id: string, slug: string, status = "running"): void {
  const old = new Date(Date.now() - 5 * 60_000);
  fake.db.collection("mcp_jobs").docs.push({
    _id: id,
    owner: editor.email,
    owner_role: editor.role,
    kind: "create_site",
    input: { ...args({ slug }), vertical_id: "v-pets", preferred_days: ["Tuesday", "Thursday"] },
    status,
    steps: [{ name: "create", status: status === "failed" ? "failed" : "running", at: old }],
    logs: [],
    run_id: "deadrun",
    created_at: old,
    heartbeat_at: old,
    finished_at: status === "failed" ? old : null,
  });
}

function seedClaim(slug: string, jobId: string, created = false): void {
  fake.db.collection("mcp_locks").docs.push({
    _id: `site-slug:${slug}`,
    holder: `job:${jobId}`,
    created,
    claimed_at: new Date(),
    expires_at: new Date(Date.now() + 24 * 3600_000),
  });
}

function claimDoc(slug: string): Record<string, unknown> | undefined {
  return fake.cols.get("mcp_locks")?.docs.find((d) => d._id === `site-slug:${slug}`);
}

beforeEach(() => {
  resetRateLimitForTests();
  resetMcpIndexesForTests();
  fake.cols.clear();
  index = { sites: [] };
  createMock.mockReset();
  createMock.mockImplementation(async (form: WizardFormData) => ({
    stagingUrl: previewUrl(form.pagesProjectName),
    siteFolder: form.pagesProjectName,
  }));
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(response(200));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("create_site input checks", () => {
  it("refuses 3 topics (and 6) with a UserError", async () => {
    const client = await connect(editor);
    const three = await call(client, args({ topics: topics(3) }));
    expect(three.isError).toBe(true);
    expect(three.text).toBe("A site needs 4–5 menu topics; you gave 3.");
    const six = await call(client, args({ topics: topics(6) }));
    expect(six.text).toBe("A site needs 4–5 menu topics; you gave 6.");
    expect(createMock).not.toHaveBeenCalled();
    expect(fake.cols.get("mcp_jobs")?.docs ?? []).toHaveLength(0);
  });

  it("refuses a bad slug", async () => {
    const client = await connect(editor);
    for (const slug of ["Bad_Slug", "-wag", "wag-", "wag--notes", "a".repeat(64), ""]) {
      resetRateLimitForTests(); // 3/min would stop the loop
      const r = await call(client, args({ slug }));
      expect(r.isError, slug).toBe(true);
      expect(r.text, slug).toMatch(/^The slug ".*" isn't valid: use 1–63 lowercase letters, digits and single hyphens/);
    }
  });

  it("refuses a reserved slug", async () => {
    const client = await connect(editor);
    const r = await call(client, args({ slug: "authors" }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe('"authors" is reserved by the platform; choose a different slug.');
  });

  it("refuses a slug that already exists, live or deleted", async () => {
    index = {
      sites: [{ domain: "wagnotes", status: "Live", staging_branch: "staging/wagnotes" }],
      deleted: [{ domain: "oldpaws", status: "Staging" }],
    };
    const client = await connect(editor);
    const live = await call(client, args());
    expect(live.isError).toBe(true);
    expect(live.text).toBe('A site called "wagnotes" already exists; choose a different slug.');
    const deleted = await call(client, args({ slug: "oldpaws" }));
    expect(deleted.text).toBe(
      'A deleted site called "oldpaws" is still in the trash; restore it or choose a different slug.',
    );
  });

  it("refuses duplicate topic names and bad preferred_days", async () => {
    const client = await connect(editor);
    const dup = topics(4);
    dup[3] = { name: "topic 1", filter: null };
    expect((await call(client, args({ topics: dup }))).text).toBe('Topic names must be different; "topic 1" is repeated.');
    expect((await call(client, args({ preferred_days: ["Monday", "Tuesday", "Friday"] }))).text).toBe(
      "preferred_days takes 1–2 different weekdays.",
    );
    resetRateLimitForTests();
    expect((await call(client, args({ preferred_days: ["Monday", "Monday"] }))).text).toBe(
      "preferred_days takes 1–2 different weekdays.",
    );
  });

  it("a viewer gets view-only", async () => {
    const client = await connect(viewer);
    const r = await call(client, args());
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Your access is view-only");
  });

  it("allows 3 calls a minute per person", async () => {
    const client = await connect(editor);
    for (let i = 0; i < 3; i++) await call(client, args({ topics: topics(3) }));
    expect((await call(client, args())).text).toBe("Too many requests, try again in a minute");
  });
});

describe("create_site job", () => {
  it("returns a job_id at once, before the site is created", async () => {
    const gate = deferred<{ stagingUrl: string; siteFolder: string }>();
    createMock.mockImplementation(() => gate.promise);
    const client = await connect(editor);
    const r = await call(client, args());
    expect(r.isError).toBe(false);
    expect(r.data.job_id).toMatch(/^mcpjob_[0-9a-f]{16}$/);
    const view = await job(r.data.job_id!);
    expect(view.kind).toBe("create_site");
    expect(view.status).toBe("running");
    gate.resolve({ stagingUrl: previewUrl("wagnotes"), siteFolder: "wagnotes" });
    await vi.waitFor(async () => expect((await job(r.data.job_id!)).status).toBe("done"));
  });

  it("creates the site once with the built form, polls the preview, and ends done", async () => {
    const client = await connect(editor);
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(200));

    const r = await call(client, args());
    const id = r.data.job_id!;
    await vi.advanceTimersByTimeAsync(0);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await job(id)).status).toBe("running");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const view = await job(id);
    expect(view.status).toBe("done");
    expect(view.steps.map((s) => [s.name, s.status])).toEqual([
      ["create", "done"],
      ["wait_preview", "done"],
    ]);
    const form = createMock.mock.calls[0]![0];
    expect(form.pagesProjectName).toBe("wagnotes");
    expect(form.topics).toEqual(["Topic 1", "Topic 2", "Topic 3", "Topic 4", "Topic 5"]);
    expect(form.topics_v2[0]!.source).toEqual({ type: "filter", category_ids: [], tag_ids: [] });
    expect(form.topics_v2[1]!.source).toEqual({ type: "filter", category_ids: ["c1"], tag_ids: ["t1"] });
    expect(form.articlesPerDay).toBe(1);
    expect(form.logoHeight).toBe(62);

    const result = view.result as { site: string; staging_url: string; preferred_days: string[] };
    expect(result.site).toBe("wagnotes");
    expect(result.staging_url).toBe(previewUrl("wagnotes"));
    expect(result.preferred_days).toEqual(form.preferredDays);
    expect(result.preferred_days).toHaveLength(2);
    expect(new Set(result.preferred_days).size).toBe(2);
    for (const d of result.preferred_days) expect(WEEKDAYS_MON_FRI).toContain(d);

    expect(fetchMock.mock.calls[0]![0]).toBe(previewUrl("wagnotes"));
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "HEAD" });
    // The lock was released.
    expect(fake.cols.get("mcp_locks")!.docs).toHaveLength(0);
  });

  it("keeps given preferred_days and articles_per_day", async () => {
    const client = await connect(editor);
    const r = await call(client, args({ preferred_days: ["Thursday", "Sunday"], articles_per_day: 2 }));
    await vi.waitFor(async () => expect((await job(r.data.job_id!)).status).toBe("done"));
    expect(createMock.mock.calls[0]![0].preferredDays).toEqual(["Thursday", "Sunday"]);
    expect(createMock.mock.calls[0]![0].articlesPerDay).toBe(2);
    expect(((await job(r.data.job_id!)).result as { preferred_days: string[] }).preferred_days).toEqual([
      "Thursday",
      "Sunday",
    ]);
  });

  it("skips wait_preview with a note when the preview isn't up after 180 s, and still ends done", async () => {
    const client = await connect(editor);
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(response(404));
    const r = await call(client, args());
    const id = r.data.job_id!;
    await vi.advanceTimersByTimeAsync(175_000);
    expect((await job(id)).status).toBe("running");
    await vi.advanceTimersByTimeAsync(10_000);

    const view = await job(id);
    expect(view.status).toBe("done");
    expect(view.steps[1]).toMatchObject({ name: "wait_preview", status: "skipped", detail: PREVIEW_SYNCING_NOTE });
    expect(PREVIEW_SYNCING_NOTE).toBe("preview still syncing; it usually appears within a few minutes");
    // Every 5 s from 0 to 180 s.
    expect(fetchMock).toHaveBeenCalledTimes(37);
    expect((view.result as { staging_url: string }).staging_url).toBe(previewUrl("wagnotes"));
  });

  it("a fetch error counts as not up yet", async () => {
    const client = await connect(editor);
    vi.useFakeTimers();
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(response(204));
    const r = await call(client, args());
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await job(r.data.job_id!)).status).toBe("done");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a second concurrent create_site waits for the lock; both finish, in sequence", async () => {
    const client = await connect(editor);
    vi.useFakeTimers();
    const firstGate = deferred<{ stagingUrl: string; siteFolder: string }>();
    const order: string[] = [];
    createMock.mockImplementation(async (form: WizardFormData) => {
      order.push(`start ${form.pagesProjectName}`);
      if (form.pagesProjectName === "wagnotes") await firstGate.promise;
      order.push(`end ${form.pagesProjectName}`);
      return { stagingUrl: previewUrl(form.pagesProjectName), siteFolder: form.pagesProjectName };
    });

    const a = (await call(client, args())).data.job_id!;
    await vi.advanceTimersByTimeAsync(0);
    const b = (await call(client, args({ slug: "purrfacts", site_name: "Purr Facts" }))).data.job_id!;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order).toEqual(["start wagnotes"]);
    expect((await job(b)).status).toBe("running");
    expect((await job(b)).current_step).toBe("create");

    firstGate.resolve({ stagingUrl: previewUrl("wagnotes"), siteFolder: "wagnotes" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(order).toEqual(["start wagnotes", "end wagnotes", "start purrfacts", "end purrfacts"]);
    expect((await job(a)).status).toBe("done");
    expect((await job(b)).status).toBe("done");
    expect(((await job(b)).result as { site: string }).site).toBe("purrfacts");
  });

  it("the second job waits for the lock for up to 10 minutes (the lock's ttl), then runs", async () => {
    expect(LOCK_WAIT_MS).toBe(10 * 60_000);
    const client = await connect(editor);
    vi.useFakeTimers();
    const gate = deferred<{ stagingUrl: string; siteFolder: string }>();
    createMock.mockImplementationOnce(() => gate.promise);
    const a = (await call(client, args())).data.job_id!;
    await vi.advanceTimersByTimeAsync(0);
    const b = (await call(client, args({ slug: "purrfacts" }))).data.job_id!;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    // Well past the old 30 s: still waiting, not failed.
    expect((await job(b)).status).toBe("running");
    expect(createMock).toHaveBeenCalledTimes(1);

    gate.resolve({ stagingUrl: previewUrl("wagnotes"), siteFolder: "wagnotes" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await job(a)).status).toBe("done");
    expect((await job(b)).status).toBe("done");
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(LOCK_BUSY_MESSAGE).toBeTruthy();
  });

  it("a create that waits out the lock fails the job with a resume_job hint, not 'try again'", async () => {
    vi.useFakeTimers();
    // Another holder keeps the site-create lock for longer than the wait.
    fake.db.collection("mcp_locks").docs.push({
      _id: "site-create",
      holder: "someone-else",
      expires_at: new Date(Date.now() + 60 * 60_000),
      acquired_at: new Date(),
    });
    const client = await connect(editor);
    const a = (await call(client, args())).data.job_id!;
    await vi.advanceTimersByTimeAsync(LOCK_WAIT_MS + 5_000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect((await job(a)).status).toBe("failed"));
    expect((await job(a)).error).toBe("Another site change is running right now. In a minute, resume this job with resume_job.");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("resumed after a crash mid-create: takes back its own lock, skips creating the site it made", async () => {
    vi.useFakeTimers();
    // A job interrupted inside `create`, after createSiteCore had written the index entry.
    const id = "mcpjob_00000000000000aa";
    seedInterruptedJob(id, "wagnotes");
    seedClaim("wagnotes", id, true); // its createSiteCore had succeeded
    // Its lock is still held (not yet expired) under the job's holder.
    fake.db.collection("mcp_locks").docs.push({
      _id: "site-create",
      holder: `job:${id}`,
      expires_at: new Date(Date.now() + 5 * 60_000),
      acquired_at: new Date(Date.now() - 5 * 60_000),
    });
    index = {
      sites: [
        { domain: "wagnotes", status: "Staging", staging_branch: "staging/wagnotes", preview_url: previewUrl("wagnotes") },
      ],
    };
    expect((await job(id)).status).toBe("interrupted");

    await resumeJob(id, editor);
    await vi.advanceTimersByTimeAsync(0);

    const view = await job(id);
    expect(view.status).toBe("done");
    expect(createMock).not.toHaveBeenCalled();
    expect(view.steps[0]).toMatchObject({ name: "create", status: "skipped" });
    expect(view.steps[0]!.detail).toContain("already exists");
    expect(view.result).toEqual({
      site: "wagnotes",
      staging_url: previewUrl("wagnotes"),
      preferred_days: ["Tuesday", "Thursday"],
    });
    // Lock released, claim released once done.
    expect(fake.cols.get("mcp_locks")!.docs).toHaveLength(0);
  });

  it("resumed holding its claim but not marked created (e.g. the wizard UI made the site): refused, not skipped", async () => {
    const id = "mcpjob_00000000000000a2";
    seedInterruptedJob(id, "wagnotes");
    seedClaim("wagnotes", id, false);
    index = { sites: [{ domain: "wagnotes", status: "Staging", staging_branch: "staging/wagnotes" }] };
    await resumeJob(id, editor);
    await vi.waitFor(async () => expect((await job(id)).status).toBe("failed"));
    expect((await job(id)).error).toBe('A site called "wagnotes" already exists; choose a different slug.');
    expect((await job(id)).steps[0]!.status).toBe("failed");
    expect(createMock).not.toHaveBeenCalled();
  });

  it("marks its claim created right after createSiteCore succeeds", async () => {
    const client = await connect(editor);
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(response(404)); // stay in wait_preview
    const r = await call(client, args());
    await vi.advanceTimersByTimeAsync(0);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(claimDoc("wagnotes")).toMatchObject({ holder: `job:${r.data.job_id}`, created: true });
    await vi.advanceTimersByTimeAsync(181_000);
    expect((await job(r.data.job_id!)).status).toBe("done");
    expect(claimDoc("wagnotes")).toBeUndefined();
  });

  it("resumed without its claim (crashed before claiming), an existing site is someone else's: refused, not skipped", async () => {
    const id = "mcpjob_00000000000000ab";
    seedInterruptedJob(id, "wagnotes");
    index = { sites: [{ domain: "wagnotes", status: "Staging", staging_branch: "staging/wagnotes" }] };
    await resumeJob(id, editor);
    await vi.waitFor(async () => expect((await job(id)).status).toBe("failed"));
    expect((await job(id)).error).toBe('A site called "wagnotes" already exists; choose a different slug.');
    expect(createMock).not.toHaveBeenCalled();
  });

  it("resumed, a slug that is now a deleted site fails clearly without creating anything", async () => {
    index = { sites: [], deleted: [{ domain: "purrfacts", status: "Staging", staging_branch: "staging/purrfacts" }] };
    const id = "mcpjob_00000000000000bb";
    seedInterruptedJob(id, "purrfacts");
    seedClaim("purrfacts", id);
    await resumeJob(id, editor);
    await vi.waitFor(async () => expect((await job(id)).status).toBe("failed"));
    expect((await job(id)).error).toBe(
      'A deleted site called "purrfacts" is still in the trash; restore it or choose a different slug.',
    );
    expect(createMock).not.toHaveBeenCalled();
  });

  it("a slug claimed by another unfinished job is refused inside the step (the in-step guard)", async () => {
    // Job cc holds the claim and is still running; job dd (same slug) got past the call-time check.
    seedInterruptedJob("mcpjob_00000000000000cc", "wagnotes");
    fake.cols.get("mcp_jobs")!.docs[0]!.heartbeat_at = new Date(); // live
    seedClaim("wagnotes", "mcpjob_00000000000000cc");
    seedInterruptedJob("mcpjob_00000000000000dd", "wagnotes");
    index = { sites: [{ domain: "wagnotes", status: "Staging", staging_branch: "staging/wagnotes" }] };

    await resumeJob("mcpjob_00000000000000dd", editor);
    await vi.waitFor(async () => expect((await job("mcpjob_00000000000000dd")).status).toBe("failed"));
    expect((await job("mcpjob_00000000000000dd")).error).toBe(
      '"wagnotes" is already being created by staff@atomiclabs.io (job mcpjob_00000000000000cc, running). Check it with get_job, or cancel it with cancel_job.',
    );
    expect(createMock).not.toHaveBeenCalled();
    expect(claimDoc("wagnotes")!.holder).toBe("job:mcpjob_00000000000000cc");
  });

  it("takes over a claim left by a failed job, and creates the site when it isn't in the index", async () => {
    seedInterruptedJob("mcpjob_00000000000000ee", "wagnotes", "failed");
    seedClaim("wagnotes", "mcpjob_00000000000000ee");
    const client = await connect(editor);
    const r = await call(client, args());
    expect(r.isError).toBe(false);
    await vi.waitFor(async () => expect((await job(r.data.job_id!)).status).toBe("done"));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(claimDoc("wagnotes")).toBeUndefined();
  });

  it("a known createSiteCore error reaches the person as is; others stay generic", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const msg =
      "Site files deployed but dashboard index update failed. The site will appear after a manual index update or retry.";
    createMock.mockRejectedValueOnce(new Error(msg));
    const client = await connect(editor);
    const a = (await call(client, args())).data.job_id!;
    await vi.waitFor(async () => expect((await job(a)).status).toBe("failed"));
    expect((await job(a)).error).toBe(msg);
    expect((await job(a)).steps[0]!.detail).toBe(msg);

    createMock.mockRejectedValueOnce(new Error('A site with slug "purrfacts" already exists (status: Live). Choose a different slug.'));
    const b = (await call(client, args({ slug: "purrfacts" }))).data.job_id!;
    await vi.waitFor(async () => expect((await job(b)).status).toBe("failed"));
    expect((await job(b)).error).toBe('A site with slug "purrfacts" already exists (status: Live). Choose a different slug.');

    createMock.mockRejectedValueOnce(new Error("ECONNRESET api.github.com"));
    const c = (await call(client, args({ slug: "barkbites" }))).data.job_id!;
    await vi.waitFor(async () => expect((await job(c)).status).toBe("failed"));
    expect((await job(c)).error).toBe("The job failed unexpectedly; it has been logged.");
    vi.restoreAllMocks();
  });
});

describe("create_site same-slug race", () => {
  it("a second call for a slug that is still being created is refused clearly", async () => {
    const gate = deferred<{ stagingUrl: string; siteFolder: string }>();
    createMock.mockImplementationOnce(() => gate.promise);
    const client = await connect(editor);
    const first = await call(client, args());
    expect(first.isError).toBe(false);
    // The core writes the index last, so the index is still empty here.
    const second = await call(client, args());
    expect(second.isError).toBe(true);
    expect(second.text).toBe(
      `"wagnotes" is already being created by staff@atomiclabs.io (job ${first.data.job_id}, running). Check it with get_job, or cancel it with cancel_job.`,
    );
    // Also from another person, who is told who owns it and how it can be cancelled (no get_job: they can't see it).
    const other = await connect({ email: "lead@atomiclabs.io", role: "editor" });
    expect((await call(other, args())).text).toBe(
      `"wagnotes" is already being created by staff@atomiclabs.io (job ${first.data.job_id}, running). They or an admin can cancel it with cancel_job.`,
    );
    expect(fake.cols.get("mcp_jobs")!.docs).toHaveLength(1);
    gate.resolve({ stagingUrl: previewUrl("wagnotes"), siteFolder: "wagnotes" });
    await vi.waitFor(async () => expect((await job(first.data.job_id!)).status).toBe("done"));
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("once the earlier job has failed, the slug can be tried again", async () => {
    seedInterruptedJob("mcpjob_00000000000000ff", "wagnotes", "failed");
    const client = await connect(editor);
    expect((await call(client, args())).isError).toBe(false);
  });
});

describe("create_site and an interrupted (stale) job", () => {
  it("a stale running job doesn't block the slug: a new job takes its claim over; the stale one, resumed, is refused", async () => {
    // Job A was cut off inside `create` (heartbeat 5 min old) and never resumed; it holds the claim.
    const a = "mcpjob_00000000000000a1";
    seedInterruptedJob(a, "wagnotes");
    seedClaim("wagnotes", a);
    expect((await job(a)).status).toBe("interrupted");

    const gate = deferred<void>();
    createMock.mockImplementationOnce(async (form: WizardFormData) => {
      await gate.promise;
      index = {
        sites: [{ domain: form.pagesProjectName, status: "Staging", staging_branch: `staging/${form.pagesProjectName}`, preview_url: previewUrl(form.pagesProjectName) }],
      };
      return { stagingUrl: previewUrl(form.pagesProjectName), siteFolder: form.pagesProjectName };
    });

    // 1. The call-time check ignores the stale job.
    const client = await connect(editor);
    const r = await call(client, args());
    expect(r.isError).toBe(false);
    const b = r.data.job_id!;
    // 2. The new job took the claim over.
    await vi.waitFor(() => expect(claimDoc("wagnotes")?.holder).toBe(`job:${b}`));
    expect(claimDoc("wagnotes")!.created).toBe(false);

    // 3a. A resumed while B is still creating: refused, B named.
    await resumeJob(a, editor);
    await vi.waitFor(async () => expect((await job(a)).status).toBe("failed"));
    expect((await job(a)).error).toBe(`"wagnotes" is already being created by staff@atomiclabs.io (job ${b}, running). Check it with get_job, or cancel it with cancel_job.`);

    gate.resolve();
    await vi.waitFor(async () => expect((await job(b)).status).toBe("done"));
    expect(createMock).toHaveBeenCalledTimes(1);

    // 3b. A resumed again after B finished: B's site is not A's, so refused, not skipped.
    await resumeJob(a, editor);
    await vi.waitFor(async () => expect((await job(a)).status).toBe("failed"));
    expect((await job(a)).error).toBe('A site called "wagnotes" already exists; choose a different slug.');
    expect((await job(a)).steps[0]!.status).toBe("failed");
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("queued and waiting_confirm jobs still block the slug, however old their heartbeat", async () => {
    const client = await connect(editor);
    for (const [i, status] of (["queued", "waiting_confirm"] as const).entries()) {
      fake.cols.get("mcp_jobs")?.docs.splice(0);
      resetRateLimitForTests();
      const id = `mcpjob_00000000000000c${i}`;
      seedInterruptedJob(id, "wagnotes", status);
      const r = await call(client, args());
      expect(r.isError, status).toBe(true);
      const state = status === "queued" ? "queued" : "waiting for confirmation";
      expect(r.text, status).toBe(`"wagnotes" is already being created by staff@atomiclabs.io (job ${id}, ${state}). Check it with get_job, or cancel it with cancel_job.`);
    }
  });
});

describe("create_site vertical, groups and domain", () => {
  it("matches the vertical case-insensitively and sets its id in the form", async () => {
    const client = await connect(editor);
    const r = await call(client, args({ vertical: "  pets " }));
    await vi.waitFor(async () => expect((await job(r.data.job_id!)).status).toBe("done"));
    const form = createMock.mock.calls[0]![0];
    expect(form.vertical).toBe("Pets");
    expect(form.verticalId).toBe("v-pets");
  });

  it("refuses an unknown vertical, listing the valid ones", async () => {
    const client = await connect(editor);
    const r = await call(client, args({ vertical: "Crypto" }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Unknown vertical "Crypto". Valid verticals: Pets, Food & Drink');
  });

  it("refuses unknown groups, listing the valid ones; known groups pass through", async () => {
    const client = await connect(editor);
    const bad = await call(client, args({ groups: ["taboola", "nope", "zip"] }));
    expect(bad.isError).toBe(true);
    expect(bad.text).toBe("Unknown groups: nope, zip. Valid groups: ngc, taboola");
    const ok = await call(client, args({ groups: ["taboola", "ngc"] }));
    await vi.waitFor(async () => expect((await job(ok.data.job_id!)).status).toBe("done"));
    expect(createMock.mock.calls[0]![0].groups).toEqual(["taboola", "ngc"]);
  });

  it("takes the same domain spellings as attach_domain and launch_site: lower-cased, trimmed, without scheme, www., path or port", async () => {
    const client = await connect(editor);
    for (const domain of ["wagnotes", "wag notes.com", "https://"]) {
      resetRateLimitForTests();
      const r = await call(client, args({ domain }));
      expect(r.isError, domain).toBe(true);
      expect(r.text, domain).toBe(`"${domain}" isn't a domain name; give one like wagnotes.com.`);
    }
    for (const [i, domain] of [" WagNotes.COM ", "https://www.wagnotes.com/about", "wagnotes.com:443"].entries()) {
      resetRateLimitForTests();
      const ok = await call(client, args({ slug: `wagnotes${i}`, domain }));
      expect(ok.isError, `${domain}: ${ok.text}`).toBe(false);
      await vi.waitFor(async () => expect((await job(ok.data.job_id!)).status).toBe("done"));
      expect(createMock.mock.calls[i]![0].domain, domain).toBe("wagnotes.com");
    }
  });
});
