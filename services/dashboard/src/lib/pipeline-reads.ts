// Read-side calls to the content-pipeline and the dashboard index, shared by
// the dashboard API routes and the MCP read tools so both see identical data.
import { fetchAllDomains, fetchDomainChecks } from "@/lib/domains-dashboard";
import { getDashboardIndex as readDashboardIndex } from "@/lib/db/dashboard-index";
import { readSchedulerConfig } from "@/lib/scheduler";
import {
  mergeChecks,
  mergeSite,
  naExternal,
  type AtlChecks,
  type IndexSite,
  type MergedSite,
} from "@/lib/site-checks";
import {
  buildScheduleFromBrief,
  computeNextRun,
  computeTodayExpected,
  emptyStats,
  enrichSite,
  preloadBriefs,
  type EnrichedSiteStats,
  type SchedulerGate,
  type SiteStatsResponse,
} from "@/lib/site-stats";

const CONTENT_AGENT_URL = process.env.CONTENT_AGENT_URL ?? "http://localhost:5000";
const LOCAL_FALLBACK = "http://localhost:5000";
const isLocalDev = process.env.NODE_ENV === "development";

/** Content-pipeline base URL, with the local-dev fallback (CLAUDE.md "Service Communication"). */
export function getAgentUrl(): string {
  if (isLocalDev && CONTENT_AGENT_URL.includes("content-pipeline-app")) {
    return LOCAL_FALLBACK;
  }
  return CONTENT_AGENT_URL;
}

/** A failed pipeline/index read: `status` is the HTTP status the API route should answer with. */
export class PipelineReadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "PipelineReadError";
  }
}

// ---------------------------------------------------------------------------
// Site checks
// ---------------------------------------------------------------------------

async function fetchAtlByFolder(): Promise<Map<string, AtlChecks>> {
  const map = new Map<string, AtlChecks>();
  try {
    const res = await fetch(`${getAgentUrl()}/site-checks`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return map;
    const body = (await res.json()) as { sites?: AtlChecks[] };
    const sites = Array.isArray(body.sites) ? body.sites : [];
    for (const s of sites) {
      if (s && typeof s.siteDomain === "string") map.set(s.siteDomain, s);
    }
  } catch {
    // Content agent unavailable: sync/tracking fall back to unknown.
  }
  return map;
}

async function fetchAtlForFolder(folder: string): Promise<AtlChecks | null> {
  try {
    const res = await fetch(`${getAgentUrl()}/site-checks/${encodeURIComponent(folder)}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { site?: AtlChecks } & Partial<AtlChecks>;
    const site = body.site ?? (body as AtlChecks);
    if (site && typeof site.siteDomain === "string") return site;
    return null;
  } catch {
    return null;
  }
}

/**
 * Checks for every site in the index. Each upstream is failure-isolated; only
 * an unreadable dashboard index throws (`PipelineReadError`, status 502).
 */
export async function loadAllSiteChecks(): Promise<{ sites: MergedSite[] }> {
  const [externalByDomain, atlByFolder] = await Promise.all([
    fetchAllDomains(),
    fetchAtlByFolder(),
  ]);

  let indexSites: IndexSite[];
  try {
    const index = await readDashboardIndex();
    indexSites = index.sites.map((s) => ({ domain: s.domain, custom_domain: s.custom_domain }));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to read dashboard index";
    throw new PipelineReadError(`Dashboard index unavailable: ${message}.`, 502);
  }
  return { sites: mergeChecks(indexSites, atlByFolder, externalByDomain) };
}

/** Checks for one site folder, or null when the folder isn't in the index. */
export async function loadSiteChecks(folder: string): Promise<MergedSite | null> {
  const index = await readDashboardIndex();
  const entry = index.sites.find((s) => s.domain === folder);
  if (!entry) return null;

  const [atl, external] = await Promise.all([
    fetchAtlForFolder(folder),
    entry.custom_domain ? fetchDomainChecks(entry.custom_domain) : Promise.resolve(naExternal()),
  ]);

  return mergeSite(
    { domain: entry.domain, custom_domain: entry.custom_domain },
    atl ? new Map([[entry.domain, atl]]) : new Map(),
    entry.custom_domain ? new Map([[entry.custom_domain, external]]) : new Map(),
  );
}

// ---------------------------------------------------------------------------
// Site stats
// ---------------------------------------------------------------------------

const DEFAULT_GATE: SchedulerGate = {
  enabled: true,
  run_at_hours: [14],
  timezone: "America/New_York",
};

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
    ]);
  } catch {
    return fallback;
  }
}

/**
 * Stats for every site: pipeline (Mongo) stats merged with the dashboard
 * index, schedule from the briefs and the next run. All Git reads are
 * best-effort with strict timeouts. `briefs` is returned for the route's debug block.
 */
export async function loadAllSiteStats(): Promise<{
  sites: EnrichedSiteStats[];
  briefs: Map<string, Record<string, unknown>>;
}> {
  const agentUrl = getAgentUrl();

  const [pipelineResult, index, gate] = await Promise.all([
    (async (): Promise<SiteStatsResponse[]> => {
      try {
        const res = await fetch(`${agentUrl}/site-stats`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const body = (await res.json()) as { sites?: SiteStatsResponse[] };
          return Array.isArray(body.sites) ? body.sites : [];
        }
      } catch {
        // Pipeline unreachable
      }
      return [];
    })(),
    withTimeout(readDashboardIndex().catch(() => null), 3_000, null),
    withTimeout(readSchedulerConfig().catch(() => DEFAULT_GATE), 2_000, DEFAULT_GATE),
  ]);

  const byDomain = new Map<string, SiteStatsResponse>(pipelineResult.map((s) => [s.siteDomain, s]));
  if (index) {
    for (const entry of index.sites) {
      if (!byDomain.has(entry.domain)) {
        byDomain.set(entry.domain, emptyStats(entry.domain));
      }
    }
  }

  // Briefs are the source of truth for schedule data (Mongo may hold stale snapshots).
  const allDomains = [...byDomain.keys()];
  const briefs = await withTimeout(
    preloadBriefs(allDomains),
    10_000,
    new Map<string, Record<string, unknown>>(),
  );

  const now = new Date();
  const sites: EnrichedSiteStats[] = [...byDomain.values()].map((site) => {
    const brief = briefs.get(site.siteDomain);
    const rawSchedule = (brief ? buildScheduleFromBrief(brief) : null) ?? site.schedule;
    const schedule = rawSchedule
      ? { ...rawSchedule, nextRun: computeNextRun(gate, rawSchedule.preferredDays, now) }
      : null;
    const todayExpected = rawSchedule
      ? computeTodayExpected(rawSchedule.articlesPerDay, rawSchedule.preferredDays, now)
      : 0;
    return {
      ...site,
      recentArticles: [],
      reviewCount: 0,
      generalImages: 0,
      schedule,
      today: { created: site.today?.created ?? 0, expected: todayExpected },
    };
  });
  return { sites, briefs };
}

/** Enriched stats for one site. Throws `PipelineReadError` (404 / 502) when the pipeline can't answer. */
export async function loadSiteStats(domain: string): Promise<EnrichedSiteStats> {
  let site: SiteStatsResponse;
  try {
    const res = await fetch(`${getAgentUrl()}/site-stats/${encodeURIComponent(domain)}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new PipelineReadError(
        `Content agent returned HTTP ${res.status} for /site-stats/${domain}.`,
        res.status === 404 ? 404 : 502,
      );
    }
    const body = (await res.json()) as { site?: SiteStatsResponse };
    if (!body.site) {
      throw new PipelineReadError(`No stats returned for ${domain}.`, 502);
    }
    site = body.site;
  } catch (error) {
    if (error instanceof PipelineReadError) throw error;
    const message = error instanceof Error ? error.message : "Failed to reach content agent";
    throw new PipelineReadError(`Content agent unavailable: ${message}. Is the agent running?`, 502);
  }

  const gate = await readSchedulerConfig();
  return enrichSite(site, gate, new Date());
}

// ---------------------------------------------------------------------------
// Site costs
// ---------------------------------------------------------------------------

/** Pipeline `/site-costs` (all sites) or `/site-costs/:domain`. Throws `PipelineReadError` (502). */
export async function loadSiteCosts(domain?: string): Promise<Record<string, unknown>> {
  const path = domain ? `/site-costs/${encodeURIComponent(domain)}` : "/site-costs";
  try {
    const res = await fetch(`${getAgentUrl()}${path}`, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      throw new PipelineReadError(`Content agent returned HTTP ${res.status} for ${domain ? `/site-costs/${domain}` : "/site-costs"}.`, 502);
    }
    return (await res.json()) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof PipelineReadError) throw error;
    const message = error instanceof Error ? error.message : "Failed to reach content agent";
    throw new PipelineReadError(`Content agent unavailable: ${message}.`, 502);
  }
}

// ---------------------------------------------------------------------------
// Queue + jobs
// ---------------------------------------------------------------------------

/** Pipeline `/jobs`. Never throws: `unavailable: true` in the body means the queue can't be read. */
export async function loadQueueJobs(
  status: string,
  limit: string | number,
): Promise<Record<string, unknown>> {
  try {
    const resp = await fetch(
      `${getAgentUrl()}/jobs?status=${encodeURIComponent(status)}&limit=${limit}`,
    );
    const data = (await resp.json()) as Record<string, unknown>;
    if (!resp.ok || data.unavailable) {
      return { jobs: [], error: data.error ?? "Queue not available", unavailable: true };
    }
    return data;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reach content pipeline";
    return { jobs: [], error: message, unavailable: true };
  }
}

/** Pipeline `/job/:id`. Never throws: an unreachable pipeline comes back as status 502. */
export async function loadJob(id: string): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
  try {
    const resp = await fetch(`${getAgentUrl()}/job/${encodeURIComponent(id)}`);
    const body = (await resp.json()) as Record<string, unknown>;
    return { httpStatus: resp.status, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reach content agent";
    return { httpStatus: 502, body: { status: "error", message } };
  }
}
