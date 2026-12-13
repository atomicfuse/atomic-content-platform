// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * www. and en. after a go-live, against an in-memory Cloudflare: worker custom
 * domains, Pages projects (10 per page) with their domains (20 per page), and
 * the zone's DNS records. The real `lib/cloudflare.ts` helpers talk to it too.
 */

const ACCOUNT = "acc-1";
const ZONE = "zone-1";
const MANAGER = "atl-sites-workers-manager";

interface FakeProject {
  name: string;
  subdomain: string;
  domains: Array<{ name: string; status: string }>;
}

interface FakeCf {
  workerDomains: Array<{ hostname: string; service: string }>;
  projects: FakeProject[];
  dns: Array<{ id: string; type: string; name: string; content: string; proxied?: boolean }>;
  pagesAddError: string | null;
  dnsAddError: string | null;
  projectsListError: string | null;
  writes: string[];
}

let cf: FakeCf;

function project(name: string, count: number, extra: string[] = []): FakeProject {
  const domains = Array.from({ length: count }, (_, i) => ({ name: `en.site${i}-${name}.com`, status: "active" }));
  for (const d of extra) domains.push({ name: d, status: "active" });
  return { name, subdomain: `${name}.pages.dev`, domains };
}

function ok(result: unknown, info?: { page: number; total_pages: number }): Response {
  return Response.json({ success: true, result, errors: [], ...(info ? { result_info: info } : {}) });
}

function fail(message: string): Response {
  return Response.json({ success: false, result: null, errors: [{ code: 1000, message }] });
}

function paged<T>(items: T[], url: URL, perPage: number): Response {
  const page = Number(url.searchParams.get("page") ?? "1");
  const total = Math.max(1, Math.ceil(items.length / perPage));
  return ok(items.slice((page - 1) * perPage, page * perPage), { page, total_pages: total });
}

async function fakeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const path = url.pathname.replace("/client/v4", "");
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

  if (path === `/accounts/${ACCOUNT}/workers/domains`) {
    if (method === "GET") {
      const host = url.searchParams.get("hostname");
      return ok(cf.workerDomains.filter((d) => !host || d.hostname === host));
    }
    if (method === "PUT") {
      const hostname = String(body.hostname);
      if (cf.dns.some((r) => r.name === hostname && ["A", "AAAA", "CNAME"].includes(r.type))) {
        return fail(`Hostname '${hostname}' already has externally managed DNS records (A, CNAME, etc).`);
      }
      cf.writes.push(`worker+ ${hostname}`);
      cf.workerDomains.push({ hostname, service: String(body.service) });
      return ok({ id: `wd-${hostname}` });
    }
  }
  if (path === `/accounts/${ACCOUNT}/pages/projects` && method === "GET") {
    if (cf.projectsListError) return fail(cf.projectsListError);
    const all = [...cf.projects.map((p) => ({ name: p.name, subdomain: p.subdomain })), { name: "vmoze-lp-sample", subdomain: "vmoze.pages.dev" }];
    return paged(all, url, 10);
  }
  const pagesDomains = /^\/accounts\/acc-1\/pages\/projects\/([^/]+)\/domains$/.exec(path);
  if (pagesDomains) {
    const p = cf.projects.find((x) => x.name === pagesDomains[1]);
    if (!p) return fail("Project not found.");
    if (method === "GET") return paged(p.domains, url, 20);
    if (method === "POST") {
      if (cf.pagesAddError) return fail(cf.pagesAddError);
      cf.writes.push(`pages+ ${p.name} ${String(body.name)}`);
      p.domains.push({ name: String(body.name), status: "initializing" });
      return ok({ name: body.name });
    }
  }
  if (path === `/zones/${ZONE}/dns_records`) {
    if (method === "GET") return ok(cf.dns.filter((r) => r.name === url.searchParams.get("name")));
    if (method === "POST") {
      if (cf.dnsAddError) return fail(cf.dnsAddError);
      cf.writes.push(`dns+ ${String(body.type)} ${String(body.name)} -> ${String(body.content)} proxied=${String(body.proxied)}`);
      cf.dns.push({ id: `r${cf.dns.length}`, type: String(body.type), name: String(body.name), content: String(body.content) });
      return ok({});
    }
  }
  const dnsDelete = /^\/zones\/zone-1\/dns_records\/(.+)$/.exec(path);
  if (dnsDelete && method === "DELETE") {
    const r = cf.dns.find((x) => x.id === dnsDelete[1]);
    cf.writes.push(`dns- ${r?.type} ${r?.name}`);
    cf.dns = cf.dns.filter((x) => x.id !== dnsDelete[1]);
    return ok(null);
  }
  throw new Error(`fake Cloudflare: no route for ${method} ${path}`);
}

process.env.CLOUDFLARE_API_TOKEN = "test-token";
process.env.CLOUDFLARE_ACCOUNT_ID = ACCOUNT;

const { ensureExtraHostnames } = await import("../extra-hostnames");

beforeEach(() => {
  cf = {
    workerDomains: [{ hostname: "wagnotes.com", service: MANAGER }],
    projects: [project("cf-static-mkt", 100), project("cf-static-mkt-2", 22)],
    dns: [{ id: "root", type: "AAAA", name: "wagnotes.com", content: "100::" }],
    pagesAddError: null,
    dnsAddError: null,
    projectsListError: null,
    writes: [],
  };
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("ensureExtraHostnames", () => {
  it("adds www. to the worker and en. to the newest project with room, with a proxied CNAME", async () => {
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.www).toMatchObject({ hostname: "www.wagnotes.com", state: "added" });
    expect(r.en).toMatchObject({
      hostname: "en.wagnotes.com",
      state: "added",
      project: "cf-static-mkt-2",
      detail: "Added en.wagnotes.com to cf-static-mkt-2 (23 of 100).",
    });
    expect(r.warnings).toEqual([]);
    expect(cf.writes).toEqual([
      "worker+ www.wagnotes.com",
      "pages+ cf-static-mkt-2 en.wagnotes.com",
      "dns+ CNAME en.wagnotes.com -> cf-static-mkt-2.pages.dev proxied=true",
    ]);
    expect(cf.workerDomains.find((d) => d.hostname === "www.wagnotes.com")?.service).toBe(MANAGER);
  });

  it("skips both when someone already added them by hand (en. on page 2 of an older, full project)", async () => {
    cf.workerDomains.push({ hostname: "www.wagnotes.com", service: MANAGER });
    cf.projects[0] = project("cf-static-mkt", 99, ["en.wagnotes.com"]);
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.www.state).toBe("already_there");
    expect(r.en).toMatchObject({ state: "already_there", project: "cf-static-mkt" });
    expect(cf.writes).toEqual([]);
  });

  it("leaves www. alone when it is on another worker", async () => {
    cf.workerDomains.push({ hostname: "www.wagnotes.com", service: "atomic-site-worker" });
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.www.state).toBe("manual");
    expect(r.www.detail).toContain("atomic-site-worker");
    expect(cf.writes.filter((w) => w.startsWith("worker+"))).toEqual([]);
  });

  it("clears a leftover www. DNS record and retries, like the root domain", async () => {
    cf.dns.push({ id: "parked", type: "A", name: "www.wagnotes.com", content: "1.2.3.4" });
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.www.state).toBe("added");
    expect(cf.writes.slice(0, 2)).toEqual(["dns- A www.wagnotes.com", "worker+ www.wagnotes.com"]);
  });

  it("when every project is full, adds nothing and says to create the next one", async () => {
    cf.projects = [project("cf-static-mkt", 100), project("cf-static-mkt-2", 100)];
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.state).toBe("manual");
    expect(r.en.detail).toContain("Create cf-static-mkt-3");
    expect(r.warnings).toEqual([
      "Every cf-static-mkt Pages project is full (cf-static-mkt 100 of 100, cf-static-mkt-2 100 of 100). Create cf-static-mkt-3 in Cloudflare Pages, the same way as the others, then add en.wagnotes.com to it by hand.",
    ]);
    expect(cf.writes.filter((w) => !w.startsWith("worker+"))).toEqual([]);
    // www. is still added.
    expect(r.www.state).toBe("added");
  });

  it("warns when the project is nearly full, and when the add fills it", async () => {
    cf.projects[1] = project("cf-static-mkt-2", 95);
    let r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.detail).toContain("96 of 100");
    expect(r.warnings).toEqual(["cf-static-mkt-2 has 4 places left of 100. Create cf-static-mkt-3 in Cloudflare Pages soon."]);

    cf.projects[1] = project("cf-static-mkt-2", 99);
    cf.dns = [];
    r = await ensureExtraHostnames("cooknest.com", ZONE, "cooknest");
    expect(r.warnings).toEqual([
      "cf-static-mkt-2 is now full (100 of 100). Create cf-static-mkt-3 in Cloudflare Pages before the next site goes live.",
    ]);
  });

  it("uses a new project (cf-static-mkt-3) as soon as it exists", async () => {
    cf.projects.push(project("cf-static-mkt-3", 0));
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en).toMatchObject({ state: "added", project: "cf-static-mkt-3" });
    expect(cf.writes).toContain("dns+ CNAME en.wagnotes.com -> cf-static-mkt-3.pages.dev proxied=true");
  });

  it("keeps an en. CNAME that already points at the project, and adds only the domain", async () => {
    cf.dns.push({ id: "en", type: "CNAME", name: "en.wagnotes.com", content: "cf-static-mkt-2.pages.dev" });
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.state).toBe("added");
    expect(cf.writes.filter((w) => w.startsWith("dns"))).toEqual([]);
  });

  it("doesn't touch an en. DNS record that points somewhere else", async () => {
    cf.dns.push({ id: "en", type: "CNAME", name: "en.wagnotes.com", content: "somewhere.example.net" });
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.state).toBe("manual");
    expect(r.en.detail).toContain("somewhere.example.net");
    expect(cf.writes.filter((w) => w.startsWith("pages") || w.startsWith("dns"))).toEqual([]);
  });

  it("reports a refused Pages add (e.g. no permission) as a manual step, without throwing", async () => {
    cf.pagesAddError = "Authentication error";
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.state).toBe("manual");
    expect(r.en.detail).toBe("Couldn't add en.wagnotes.com to cf-static-mkt-2 (Authentication error). Add it by hand.");
    expect(r.www.state).toBe("added");
  });

  it("says which DNS record to add by hand when only the CNAME fails", async () => {
    cf.dnsAddError = "DNS write refused";
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.state).toBe("manual");
    expect(r.en.detail).toContain("Add a proxied CNAME en -> cf-static-mkt-2.pages.dev by hand.");
  });

  it("never throws when Cloudflare can't be read", async () => {
    cf.projectsListError = "Internal error";
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes");
    expect(r.en.state).toBe("manual");
    expect(r.en.detail).toContain("Internal error");
  });

  it("check-only changes nothing and says what it would do", async () => {
    const r = await ensureExtraHostnames("wagnotes.com", ZONE, "wagnotes", { checkOnly: true });
    expect(r.www.state).toBe("would_add");
    expect(r.en).toMatchObject({ state: "would_add", project: "cf-static-mkt-2", detail: expect.stringContaining("23 of 100") });
    expect(cf.writes).toEqual([]);
  });

  it("leaves a domain that isn't a root domain alone", async () => {
    const r = await ensureExtraHostnames("www.wagnotes.com", ZONE, "wagnotes");
    expect([r.www.state, r.en.state]).toEqual(["skipped", "skipped"]);
    expect(cf.writes).toEqual([]);
  });
});
