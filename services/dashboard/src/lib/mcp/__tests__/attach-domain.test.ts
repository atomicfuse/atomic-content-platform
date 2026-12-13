// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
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

interface Entry {
  domain: string;
  custom_domain: string | null;
  status: string;
  staging_branch: string | null;
}
let sites: Entry[] = [];
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(async (): Promise<unknown> => ({ sites: structuredClone(sites) })),
}));

vi.mock("@/lib/site-domain", () => ({
  getAvailableZonesCore: vi.fn(async () => [
    { domain: "wagnotes.com", zoneId: "zone-wag" },
    { domain: "cooknest.com", zoneId: "zone-cook" },
  ]),
  attachCustomDomainCore: vi.fn(async () => ({ success: true })),
}));

vi.mock("../locks", async (importOriginal) => {
  const real = await importOriginal<typeof import("../locks")>();
  return { ...real, withLock: vi.fn(real.withLock) };
});

import { attachCustomDomainCore, getAvailableZonesCore } from "@/lib/site-domain";
import type { ExtraHostnamesReport } from "@/lib/extra-hostnames";

/** What attachCustomDomainCore reports for www. and en. */
const EXTRAS: ExtraHostnamesReport = {
  www: { hostname: "www.wagnotes.com", state: "already_there", detail: "www.wagnotes.com is already on atl-sites-workers-manager." },
  en: { hostname: "en.wagnotes.com", state: "added", project: "cf-static-mkt-2", detail: "Added en.wagnotes.com to cf-static-mkt-2 (23 of 100)." },
  warnings: [],
};
import { LOCK_BUSY_MESSAGE, withLock } from "../locks";
import { DOMAIN_ATTACH_TOOLS } from "../tools/domain-attach";
import { getMcpJob, resumeJob } from "../jobs";
import { resetRateLimitForTests } from "../rate-limit";
import { resetMcpIndexesForTests } from "../collections";
import { UserError, type McpCtx } from "../define-tool";

const editor: McpCtx = { email: "staff@atomiclabs.io", role: "editor" };
const viewer: McpCtx = { email: "friend@gmail.com", role: "viewer" };
const CONFIRM_FAILED = "That confirmation expired or doesn't match. Ask again.";
const WILL =
  "Attach wagnotes.com to wagnotes, register it on the worker, copy staging KV to production and turn on email routing. The site's status becomes Live.";

const attachMock = vi.mocked(attachCustomDomainCore);
const zonesMock = vi.mocked(getAvailableZonesCore);

async function connect(ctx: McpCtx): Promise<Client> {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  for (const t of DOMAIN_ATTACH_TOOLS) t.register(server, ctx);
  const [c, s] = InMemoryTransport.createLinkedPair();
  await server.connect(s);
  const client = new Client({ name: "t", version: "0.0.0" });
  await client.connect(c);
  return client;
}

async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: T; text: string }> {
  const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = res.content[0];
  const text = first && first.type === "text" ? first.text : "";
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { isError: res.isError === true, data: data as T, text };
}

async function dryRun(c: Client, site = "wagnotes", domain = "wagnotes.com"): Promise<string> {
  const r = await call<{ confirm_token: string }>(c, "attach_domain", { site, domain });
  expect(r.isError, r.text).toBe(false);
  return r.data.confirm_token;
}

async function waitForStatus(id: string, status: string): Promise<void> {
  await vi.waitFor(async () => expect((await getMcpJob(id, editor)).status).toBe(status));
}

function jobCount(): number {
  return fake.cols.get("mcp_jobs")?.docs.length ?? 0;
}

beforeEach(() => {
  resetRateLimitForTests();
  resetMcpIndexesForTests();
  fake.cols.clear();
  attachMock.mockClear();
  attachMock.mockImplementation(async () => ({ success: true, extras: EXTRAS }));
  zonesMock.mockClear();
  sites = [
    { domain: "wagnotes", custom_domain: null, status: "Ready", staging_branch: "staging/wagnotes" },
    { domain: "cooknest", custom_domain: null, status: "Ready", staging_branch: "staging/cooknest" },
  ];
});

describe("registration", () => {
  it("registers both tools; only attach_domain is destructive", async () => {
    const c = await connect(editor);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["attach_domain", "list_available_zones"]);
    for (const t of tools) {
      const sentences = (t.description ?? "").split(/(?<=\.)\s+/).filter(Boolean);
      expect(sentences.length, t.name).toBeLessThanOrEqual(2);
      expect(t.annotations?.destructiveHint, t.name).toBe(t.name === "attach_domain");
    }
  });
});

describe("list_available_zones", () => {
  it("returns the zones as { domain, zone_id } and is open to viewers", async () => {
    const c = await connect(viewer);
    const r = await call(c, "list_available_zones");
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toEqual({
      zones: [
        { domain: "wagnotes.com", zone_id: "zone-wag" },
        { domain: "cooknest.com", zone_id: "zone-cook" },
      ],
    });
  });
});

describe("attach_domain", () => {
  it("refuses viewers", async () => {
    const c = await connect(viewer);
    const r = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("Your access is view-only");
  });

  it("a dry run makes no core call, starts no job and returns a token", async () => {
    const c = await connect(editor);
    const r = await call(c, "attach_domain", { site: "wagnotes", domain: "https://www.WagNotes.com/" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data).toMatchObject({ dry_run: true, will: WILL });
    expect(String(r.data.confirm_token)).toMatch(/^atl_cf_/);
    expect(attachMock).not.toHaveBeenCalled();
    expect(jobCount()).toBe(0);
  });

  it("accepts the same domain spellings as create_site and launch_site, and refuses a non-domain", async () => {
    const c = await connect(editor);
    for (const domain of ["wagnotes.com:443", "WAGNOTES.com/about", " wagnotes.com. "]) {
      resetRateLimitForTests();
      const r = await call(c, "attach_domain", { site: "wagnotes", domain });
      expect(r.isError, `${domain}: ${r.text}`).toBe(false);
    }
    resetRateLimitForTests();
    const bad = await call(c, "attach_domain", { site: "wagnotes", domain: "wag notes" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toBe(`"wag notes" isn't a domain name; give one like wagnotes.com.`);
  });

  it("refuses a site still in Staging (not through the go-live checks yet), on the dry run and the confirm", async () => {
    const c = await connect(editor);
    const token = await dryRun(c);
    sites[0]!.status = "Staging";
    const msg = "wagnotes hasn't been through the go-live checks yet. Run publish_live on it first, then attach the domain.";
    const dry = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
    expect(dry.isError).toBe(true);
    expect(dry.text).toBe(msg);
    const confirmed = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com", confirm_token: token });
    expect(confirmed.isError).toBe(true);
    expect(confirmed.text).toBe(msg);
    expect(attachMock).not.toHaveBeenCalled();
    expect(jobCount()).toBe(0);
  });

  it("an unknown zone is refused", async () => {
    const c = await connect(editor);
    const r = await call(c, "attach_domain", { site: "wagnotes", domain: "nope.com" });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("nope.com isn't an available Cloudflare zone. Add it to Cloudflare first.");
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("a valid token starts a job that calls attachCustomDomainCore once with the looked-up zone", async () => {
    let lockHeld: unknown[] = [];
    attachMock.mockImplementationOnce(async () => {
      lockHeld = (fake.cols.get("mcp_locks")?.docs ?? []).map((d) => d._id);
      return { success: true, extras: EXTRAS };
    });
    const c = await connect(editor);
    const token = await dryRun(c);
    const r = await call<{ job_id: string; note: string }>(c, "attach_domain", {
      site: "wagnotes",
      domain: "wagnotes.com",
      confirm_token: token,
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.job_id).toMatch(/^mcpjob_/);
    expect(r.data.note).toContain("get_job");

    await waitForStatus(r.data.job_id, "done");
    expect(attachMock).toHaveBeenCalledTimes(1);
    expect(attachMock).toHaveBeenCalledWith("wagnotes", "wagnotes.com", "zone-wag");
    const view = await getMcpJob(r.data.job_id, editor);
    expect(view.kind).toBe("attach_domain");
    expect(view.steps).toEqual([expect.objectContaining({ name: "attach", status: "done" })]);
    expect(view.result).toEqual({
      attached: true,
      site: "wagnotes",
      domain: "wagnotes.com",
      status: "Live",
      extra_hostnames: EXTRAS,
    });
    // The attach runs under the site-create lock, which is released afterwards.
    expect(lockHeld).toEqual(["site-create"]);
    expect(fake.cols.get("mcp_locks")?.docs.length ?? 0).toBe(0);
  });

  it("the same token twice is refused the second time", async () => {
    const c = await connect(editor);
    const token = await dryRun(c);
    const first = await call<{ job_id: string }>(c, "attach_domain", {
      site: "wagnotes",
      domain: "wagnotes.com",
      confirm_token: token,
    });
    await waitForStatus(first.data.job_id, "done");
    const again = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com", confirm_token: token });
    expect(again.isError).toBe(true);
    expect(again.text).toBe(CONFIRM_FAILED);
    expect(attachMock).toHaveBeenCalledTimes(1);
  });

  it("a token for site A used on site B is refused (Review Focus 4)", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, "wagnotes", "wagnotes.com");
    const r = await call(c, "attach_domain", { site: "cooknest", domain: "wagnotes.com", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(CONFIRM_FAILED);
    expect(attachMock).not.toHaveBeenCalled();
    expect(jobCount()).toBe(0);
  });

  it("a token used with another domain is refused (Review Focus 4)", async () => {
    const c = await connect(editor);
    const token = await dryRun(c, "wagnotes", "wagnotes.com");
    const r = await call(c, "attach_domain", { site: "wagnotes", domain: "cooknest.com", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(CONFIRM_FAILED);
    expect(attachMock).not.toHaveBeenCalled();
    expect(jobCount()).toBe(0);
  });

  it("a token used by another person is refused", async () => {
    const c = await connect(editor);
    const token = await dryRun(c);
    const other = await connect({ email: "lead@atomiclabs.io", role: "editor" });
    const r = await call(other, "attach_domain", { site: "wagnotes", domain: "wagnotes.com", confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(CONFIRM_FAILED);
    expect(attachMock).not.toHaveBeenCalled();
  });

  describe("guards", () => {
    it("an unknown site", async () => {
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "ghost", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe("No site called ghost");
    });

    it("a site with no staging branch", async () => {
      sites[0]!.staging_branch = null;
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        "wagnotes has no staging branch, so a domain can't be attached to it. Finish creating the site in the dashboard first.",
      );
    });

    it("a site whose folder id has a dot", async () => {
      sites.push({ domain: "old.site.com", custom_domain: null, status: "Ready", staging_branch: "staging/old.site.com" });
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "old.site.com", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        "old.site.com is named after a domain, so attach_domain can't attach one to it. Use the dashboard instead.",
      );
    });

    it("a domain already attached to a different site", async () => {
      sites[1]!.custom_domain = "wagnotes.com";
      sites[1]!.status = "Live";
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe("wagnotes.com is already attached to cooknest. Detach it from cooknest in the dashboard first.");
      expect(zonesMock).not.toHaveBeenCalled();
    });

    it("a domain already attached to this site", async () => {
      sites[0]!.custom_domain = "wagnotes.com";
      sites[0]!.status = "Live";
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        "wagnotes.com is already attached to wagnotes. If an earlier attach_domain job stopped, resume it with resume_job.",
      );
      expect(attachMock).not.toHaveBeenCalled();
    });

    it("a domain held by an open launch_site job for a different site", async () => {
      const at = new Date();
      fake.db.collection("mcp_jobs").docs.push({
        _id: "mcpjob_00000000000000f1",
        owner: "lead@atomiclabs.io",
        owner_role: "editor",
        kind: "launch_site",
        input: { slug: "cooknest", custom_domain: "wagnotes.com" },
        status: "waiting_confirm",
        steps: [],
        logs: [],
        run_id: "r",
        created_at: at,
        heartbeat_at: at,
        finished_at: null,
      });
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        "wagnotes.com is being launched onto cooknest by lead@atomiclabs.io (job mcpjob_00000000000000f1, waiting for confirmation). They or an admin can cancel it with cancel_job.",
      );
      // A launch for the same site doesn't block it.
      (fake.db.collection("mcp_jobs").docs[0]!.input as Record<string, unknown>).slug = "wagnotes";
      resetRateLimitForTests();
      expect((await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" })).isError).toBe(false);
    });

    it("a site that already has another domain", async () => {
      sites[0]!.custom_domain = "oldwag.com";
      sites[0]!.status = "Live";
      const c = await connect(editor);
      const r = await call(c, "attach_domain", { site: "wagnotes", domain: "wagnotes.com" });
      expect(r.isError).toBe(true);
      expect(r.text).toBe("wagnotes already has oldwag.com attached. Detach it in the dashboard first.");
    });
  });

  it("a resumed attach runs the core again even though the index already shows Live", async () => {
    // First run: the core marks the index Live, then "crashes" before Cloudflare and prod KV.
    attachMock.mockImplementationOnce(async () => {
      sites[0]!.custom_domain = "wagnotes.com";
      sites[0]!.status = "Live";
      throw new Error("Failed to register wagnotes.com on Cloudflare: boom");
    });
    const c = await connect(editor);
    const token = await dryRun(c);
    const r = await call<{ job_id: string }>(c, "attach_domain", {
      site: "wagnotes",
      domain: "wagnotes.com",
      confirm_token: token,
    });
    await waitForStatus(r.data.job_id, "failed");
    expect(attachMock).toHaveBeenCalledTimes(1);

    await resumeJob(r.data.job_id, editor);
    await waitForStatus(r.data.job_id, "done");
    expect(attachMock).toHaveBeenCalledTimes(2);
    expect(attachMock).toHaveBeenLastCalledWith("wagnotes", "wagnotes.com", "zone-wag");
    const view = await getMcpJob(r.data.job_id, editor);
    expect(view.steps).toEqual([expect.objectContaining({ name: "attach", status: "done" })]);
    expect(view.result).toEqual({
      attached: true,
      site: "wagnotes",
      domain: "wagnotes.com",
      status: "Live",
      extra_hostnames: EXTRAS,
    });
  });

  it("waits for the site-create lock as long as create_site does (10 minutes), with the same lock name and ttl", async () => {
    const c = await connect(editor);
    const token = await dryRun(c);
    const r = await call<{ job_id: string }>(c, "attach_domain", {
      site: "wagnotes",
      domain: "wagnotes.com",
      confirm_token: token,
    });
    await waitForStatus(r.data.job_id, "done");
    const [name, ttl, , opts] = vi.mocked(withLock).mock.calls.at(-1)!;
    expect(name).toBe("site-create");
    expect(ttl).toBe(10 * 60_000);
    expect(opts).toMatchObject({ waitMs: 10 * 60_000 });
  });

  it("a busy site-create lock fails the job with a resume hint", async () => {
    vi.mocked(withLock).mockImplementationOnce(async () => {
      throw new UserError(LOCK_BUSY_MESSAGE);
    });
    const c = await connect(editor);
    const token = await dryRun(c);
    const r = await call<{ job_id: string }>(c, "attach_domain", {
      site: "wagnotes",
      domain: "wagnotes.com",
      confirm_token: token,
    });
    await waitForStatus(r.data.job_id, "failed");
    const view = await getMcpJob(r.data.job_id, editor);
    expect(view.error).toBe("Another site change is running right now. In a minute, resume this job with resume_job.");
    expect(attachMock).not.toHaveBeenCalled();
  });

  it("a clash found by the core inside the job is shown to the person", async () => {
    attachMock.mockImplementationOnce(async () => {
      throw new Error('Custom domain "wagnotes.com" is already attached to site "cooknest".');
    });
    const c = await connect(editor);
    const token = await dryRun(c);
    const r = await call<{ job_id: string }>(c, "attach_domain", {
      site: "wagnotes",
      domain: "wagnotes.com",
      confirm_token: token,
    });
    await waitForStatus(r.data.job_id, "failed");
    const view = await getMcpJob(r.data.job_id, editor);
    expect(view.error).toBe("wagnotes.com is already attached to cooknest. Detach it from cooknest in the dashboard first.");
  });
});
