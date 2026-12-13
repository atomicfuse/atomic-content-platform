/**
 * The two hostnames a live site needs besides its root domain, which the team
 * used to add by hand in Cloudflare:
 *
 * - `www.<domain>`: a Workers Custom Domain on the production worker
 *   (atl-sites-workers-manager), like the root.
 * - `en.<domain>`: a custom domain on a `cf-static-mkt` Pages project, plus a
 *   proxied CNAME `en` -> `<project>.pages.dev` in the site's zone. A Pages
 *   project holds at most 100 custom domains, so new ones go to the
 *   highest-numbered project (`cf-static-mkt`, `cf-static-mkt-2`, ...) with room.
 *
 * Each one is checked first and left alone when it already exists (people may
 * still add them by hand). Nothing here throws: a step that can't be done is
 * reported as `manual`, with what to do by hand, and never undoes a go-live.
 */
import {
  deleteConflictingDnsRecords,
  getCredentials,
  headersFromCreds,
  registerWorkerCustomDomain,
} from "@/lib/cloudflare";
import { WORKER_NAME_PROD } from "@/lib/constants";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export const STATIC_PROJECT_PREFIX = "cf-static-mkt";
/** Cloudflare's limit of custom domains per Pages project. */
export const PAGES_DOMAIN_LIMIT = 100;
/** Warn when a project has this many free places or fewer after an add. */
export const PAGES_LOW_ROOM = 5;

export type HostnameState = "already_there" | "added" | "would_add" | "manual" | "skipped";

export interface HostnameStep {
  hostname: string;
  state: HostnameState;
  /** One plain sentence: what was found or done, or what to do by hand. */
  detail: string;
  /** For `en.`: the Pages project it is on (or would go to). */
  project?: string;
}

export interface ExtraHostnamesReport {
  www: HostnameStep;
  en: HostnameStep;
  /** Things a person must do or know, e.g. a Pages project is full or nearly full. */
  warnings: string[];
}

export interface ExtraHostnamesOptions {
  /** Look only: report `would_add` instead of changing anything in Cloudflare. */
  checkOnly?: boolean;
}

interface CfResponse<T> {
  success: boolean;
  result: T;
  errors?: Array<{ code: number; message: string }>;
  result_info?: { page: number; total_pages: number };
}

interface StaticProject {
  name: string;
  /** e.g. cf-static-mkt-2.pages.dev */
  subdomain: string;
  /** 1 for `cf-static-mkt`, N for `cf-static-mkt-N`. */
  number: number;
}

const PROJECT_NAME = new RegExp(`^${STATIC_PROJECT_PREFIX}(?:-(\\d+))?$`);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function cfGet<T>(url: string, headers: HeadersInit): Promise<CfResponse<T>> {
  const res = await fetch(url, { headers });
  const data = (await res.json()) as CfResponse<T>;
  if (!data.success) {
    throw new Error((data.errors ?? []).map((e) => e.message).join(", ") || `Cloudflare returned ${res.status}`);
  }
  return data;
}

async function cfPost<T>(url: string, headers: HeadersInit, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const data = (await res.json()) as CfResponse<T>;
  if (!data.success) {
    throw new Error((data.errors ?? []).map((e) => e.message).join(", ") || `Cloudflare returned ${res.status}`);
  }
  return data.result;
}

/** Every page of a paginated Cloudflare list. */
async function cfGetAll<T>(baseUrl: string, headers: HeadersInit): Promise<T[]> {
  const out: T[] = [];
  const sep = baseUrl.includes("?") ? "&" : "?";
  for (let page = 1; page <= 50; page++) {
    const data = await cfGet<T[]>(`${baseUrl}${sep}page=${page}`, headers);
    out.push(...data.result);
    const total = data.result_info?.total_pages ?? 1;
    if (page >= total || data.result.length === 0) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// www.<domain> on the production worker
// ---------------------------------------------------------------------------

async function ensureWww(
  customDomain: string,
  zoneId: string,
  siteId: string,
  checkOnly: boolean,
): Promise<HostnameStep> {
  const hostname = `www.${customDomain}`;
  const creds = getCredentials(siteId);
  const existing = await cfGet<Array<{ hostname: string; service: string }>>(
    `${CF_API_BASE}/accounts/${creds.accountId}/workers/domains?hostname=${encodeURIComponent(hostname)}`,
    headersFromCreds(creds),
  );
  const match = existing.result.find((d) => d.hostname === hostname);
  if (match?.service === WORKER_NAME_PROD) {
    return { hostname, state: "already_there", detail: `${hostname} is already on ${WORKER_NAME_PROD}.` };
  }
  if (match) {
    return {
      hostname,
      state: "manual",
      detail: `${hostname} is on the worker ${match.service}, not ${WORKER_NAME_PROD}. Left as it is; move it by hand if it should be on ${WORKER_NAME_PROD}.`,
    };
  }
  if (checkOnly) {
    return { hostname, state: "would_add", detail: `${hostname} would be added to ${WORKER_NAME_PROD}.` };
  }

  try {
    await registerWorkerCustomDomain(hostname, zoneId, siteId);
  } catch (err) {
    // Same as the root domain: a leftover A/AAAA/CNAME record blocks the
    // registration; remove it and try once more.
    if (!errorText(err).includes("externally managed DNS")) throw err;
    await deleteConflictingDnsRecords(zoneId, hostname, siteId);
    await registerWorkerCustomDomain(hostname, zoneId, siteId);
  }
  return { hostname, state: "added", detail: `Added ${hostname} to ${WORKER_NAME_PROD}.` };
}

// ---------------------------------------------------------------------------
// en.<domain> on a cf-static-mkt Pages project
// ---------------------------------------------------------------------------

async function listStaticProjects(headers: HeadersInit, accountId: string): Promise<StaticProject[]> {
  const projects = await cfGetAll<{ name: string; subdomain: string }>(
    `${CF_API_BASE}/accounts/${accountId}/pages/projects`,
    headers,
  );
  return projects
    .flatMap((p): StaticProject[] => {
      const m = PROJECT_NAME.exec(p.name);
      return m ? [{ name: p.name, subdomain: p.subdomain, number: m[1] ? Number(m[1]) : 1 }] : [];
    })
    .sort((a, b) => a.number - b.number);
}

function nextProjectName(projects: StaticProject[]): string {
  const highest = projects.at(-1)?.number ?? 0;
  return `${STATIC_PROJECT_PREFIX}-${highest + 1}`;
}

async function ensureEn(
  customDomain: string,
  zoneId: string,
  siteId: string,
  checkOnly: boolean,
  warnings: string[],
): Promise<HostnameStep> {
  const hostname = `en.${customDomain}`;
  // The Pages projects live on the main (Assets) account; the DNS is in the site's zone.
  const pagesCreds = getCredentials();
  const pagesHeaders = headersFromCreds(pagesCreds);
  const projectsUrl = `${CF_API_BASE}/accounts/${pagesCreds.accountId}/pages/projects`;

  const projects = await listStaticProjects(pagesHeaders, pagesCreds.accountId);
  if (projects.length === 0) {
    return {
      hostname,
      state: "manual",
      detail: `No ${STATIC_PROJECT_PREFIX} Pages project was found, so ${hostname} wasn't added. Add it by hand.`,
    };
  }

  const counts = new Map<string, number>();
  for (const project of projects) {
    const domains = await cfGetAll<{ name: string; status: string }>(
      `${projectsUrl}/${project.name}/domains`,
      pagesHeaders,
    );
    const found = domains.find((d) => d.name === hostname);
    if (found) {
      return {
        hostname,
        state: "already_there",
        project: project.name,
        detail: `${hostname} is already on ${project.name} (${found.status}).`,
      };
    }
    counts.set(project.name, domains.length);
  }

  // The highest-numbered project that still has room.
  const target = [...projects].reverse().find((p) => (counts.get(p.name) ?? 0) < PAGES_DOMAIN_LIMIT);
  if (!target) {
    const full = projects.map((p) => `${p.name} ${counts.get(p.name)} of ${PAGES_DOMAIN_LIMIT}`).join(", ");
    const next = nextProjectName(projects);
    warnings.push(
      `Every ${STATIC_PROJECT_PREFIX} Pages project is full (${full}). Create ${next} in Cloudflare Pages, the same way as the others, then add ${hostname} to it by hand.`,
    );
    return {
      hostname,
      state: "manual",
      detail: `No ${STATIC_PROJECT_PREFIX} project has room, so ${hostname} wasn't added. Create ${next}, then add it by hand.`,
    };
  }

  // A DNS record someone already made for en. is kept; one pointing elsewhere stops the add.
  const dnsCreds = getCredentials(siteId);
  const dnsHeaders = headersFromCreds(dnsCreds);
  const dns = await cfGet<Array<{ type: string; content: string }>>(
    `${CF_API_BASE}/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`,
    dnsHeaders,
  );
  const records = dns.result.filter((r) => r.type === "A" || r.type === "AAAA" || r.type === "CNAME");
  const pointsAtTarget = records.some((r) => r.type === "CNAME" && r.content === target.subdomain);
  if (records.length > 0 && !pointsAtTarget) {
    const what = records.map((r) => `${r.type} ${r.content}`).join(", ");
    return {
      hostname,
      state: "manual",
      project: target.name,
      detail: `${hostname} already has a DNS record (${what}), so it wasn't changed. Add it to ${target.name} by hand if it should be there.`,
    };
  }

  const used = counts.get(target.name) ?? 0;
  if (checkOnly) {
    return {
      hostname,
      state: "would_add",
      project: target.name,
      detail: `${hostname} would be added to ${target.name} (${used + 1} of ${PAGES_DOMAIN_LIMIT}).`,
    };
  }

  try {
    await cfPost(`${projectsUrl}/${target.name}/domains`, pagesHeaders, { name: hostname });
  } catch (err) {
    return {
      hostname,
      state: "manual",
      project: target.name,
      detail: `Couldn't add ${hostname} to ${target.name} (${errorText(err)}). Add it by hand.`,
    };
  }

  if (!pointsAtTarget) {
    try {
      await cfPost(`${CF_API_BASE}/zones/${zoneId}/dns_records`, dnsHeaders, {
        type: "CNAME",
        name: hostname,
        content: target.subdomain,
        proxied: true,
      });
    } catch (err) {
      return {
        hostname,
        state: "manual",
        project: target.name,
        detail: `Added ${hostname} to ${target.name}, but the DNS record failed (${errorText(err)}). Add a proxied CNAME en -> ${target.subdomain} by hand.`,
      };
    }
  }

  const left = PAGES_DOMAIN_LIMIT - (used + 1);
  if (left <= PAGES_LOW_ROOM) {
    warnings.push(
      left === 0
        ? `${target.name} is now full (${PAGES_DOMAIN_LIMIT} of ${PAGES_DOMAIN_LIMIT}). Create ${nextProjectName(projects)} in Cloudflare Pages before the next site goes live.`
        : `${target.name} has ${left} place${left === 1 ? "" : "s"} left of ${PAGES_DOMAIN_LIMIT}. Create ${nextProjectName(projects)} in Cloudflare Pages soon.`,
    );
  }
  return {
    hostname,
    state: "added",
    project: target.name,
    detail: `Added ${hostname} to ${target.name} (${used + 1} of ${PAGES_DOMAIN_LIMIT}).`,
  };
}

// ---------------------------------------------------------------------------

/**
 * Make sure `www.<customDomain>` and `en.<customDomain>` exist, adding only
 * what is missing. Never throws.
 */
export async function ensureExtraHostnames(
  customDomain: string,
  zoneId: string,
  siteId: string,
  options: ExtraHostnamesOptions = {},
): Promise<ExtraHostnamesReport> {
  const domain = customDomain.toLowerCase();
  const checkOnly = options.checkOnly ?? false;
  const warnings: string[] = [];

  // Only a root domain gets www. and en. (a custom domain is a zone apex today).
  if (domain.startsWith("www.") || domain.startsWith("en.")) {
    const skipped = (hostname: string): HostnameStep => ({
      hostname,
      state: "skipped",
      detail: `${domain} isn't a root domain, so ${hostname} was left alone.`,
    });
    return { www: skipped(`www.${domain}`), en: skipped(`en.${domain}`), warnings };
  }

  const run = async (hostname: string, step: () => Promise<HostnameStep>): Promise<HostnameStep> => {
    try {
      return await step();
    } catch (err) {
      console.error(`[extra-hostnames] ${hostname} failed`, err);
      return { hostname, state: "manual", detail: `Couldn't check or add ${hostname} (${errorText(err)}). Add it by hand.` };
    }
  };

  const www = await run(`www.${domain}`, () => ensureWww(domain, zoneId, siteId, checkOnly));
  const en = await run(`en.${domain}`, () => ensureEn(domain, zoneId, siteId, checkOnly, warnings));
  return { www, en, warnings };
}
