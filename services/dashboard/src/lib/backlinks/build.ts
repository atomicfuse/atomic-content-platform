import { filterJunk, type OldUrl } from "./filter";
import { pickTarget, type TargetMatch, type TargetSite } from "./match";
import { normalizeHost, targetUrl, toCloudflareCsv } from "./csv";
import { bodyText, httpGet, type FetchLike } from "@/lib/domain-vetting/http";
import { CDX_MAX_BYTES, paced } from "@/lib/domain-vetting/wayback";

/**
 * Turn one site's old backlink URLs into checked redirect rows:
 *   1. drop junk (filterJunk) and URLs on another domain (counted in
 *      `dropped_summary`, not listed one by one);
 *   2. check each source on https://<host><path>: only a 404 is redirected,
 *      a real page (2xx) or an existing redirect (3xx) is left alone, and
 *      anything else (410, 5xx, errors) stays as it is. Checking stops after
 *      15 minutes or 10 timeouts in a row; unchecked sources are never redirected;
 *   3. pick a target (pickTarget);
 *   4. check each target with GET: anything but exactly 200 drops the row.
 * Only read-only HEAD/GET requests are made; nothing is written anywhere.
 *
 * The result is bounded (it is stored in Mongo as the step output and the job
 * result): `review` is complete, but `left_as_404`, `left_alone` and
 * `unchecked` keep at most 100 entries each, with a "+N more" note.
 */

export type { FetchLike };

export interface ReviewRow {
  host: string;
  from: string;
  to: string;
  match: TargetMatch;
  score: number;
  /** null when the URL came from the Wayback Machine (no backlink data). */
  ref_domains: number | null;
  note?: string;
}

export interface LeftRow {
  host: string;
  url: string;
  reason: string;
}

export interface DropCount {
  count: number;
  /** The first 10 URLs dropped for this reason. */
  examples: string[];
}

export interface SiteBacklinkResult {
  host: string;
  source: "backlinks" | "wayback";
  review: ReviewRow[];
  /** Not redirected: sources that aren't a 404, targets that aren't 200, comma paths (at most 100). */
  left_as_404: LeftRow[];
  /** Real pages (or existing redirects) on the new site: never redirected (at most 100). */
  left_alone: LeftRow[];
  /** Junk and other-domain URLs, counted per reason. */
  dropped_summary: Record<string, DropCount>;
  /** Sources not checked because the time budget ran out: never redirected (at most 100). */
  unchecked: string[];
  notes: string[];
}

export interface BacklinkSite extends TargetSite {
  /** The site's custom domain exactly as stored (a `www.` stays). */
  host: string;
}

export const WAYBACK_NOTE = "weaker: no backlink data";
export const CHECK_TIMEOUT_MS = 10_000;
export const WAYBACK_TIMEOUT_MS = 30_000;
export const CHECK_CONCURRENCY = 4;
export const MAX_URLS_PER_SITE = 500;
/** Source checks for one site stop after this long... */
export const SOURCE_BUDGET_MS = 15 * 60_000;
/** ...or after this many timeouts in a row. */
export const MAX_TIMEOUTS_IN_A_ROW = 10;
/** Longest `left_as_404` / `left_alone` / `unchecked` list kept per site. */
export const LIST_CAP = 100;
const EXAMPLES_PER_REASON = 10;
const WAYBACK_LIMIT = 5000;
const USER_AGENT = "AtomicLabsBacklinkCheck/1.0";

export type CheckOutcome = { status: number } | { error: string };

function isTimeout(err: unknown): boolean {
  const name = err && typeof err === "object" && "name" in err ? (err as { name: unknown }).name : undefined;
  return name === "TimeoutError" || name === "AbortError";
}

async function statusOf(url: string, method: "HEAD" | "GET", f: FetchLike): Promise<number> {
  const res = await f(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    headers: { "user-agent": USER_AGENT },
  });
  // Don't download a GET body we don't need.
  await res.body?.cancel().catch(() => undefined);
  return res.status;
}

/**
 * The URL's own status (redirects are not followed). HEAD first; GET when HEAD
 * is refused (405/501) or fails outright. A timeout is not retried.
 * `confirmWithGet(status)`: when it returns true for the HEAD status, GET
 * decides instead, so a decision never rests on a server that answers HEAD
 * differently from GET.
 */
export async function checkStatus(
  url: string,
  f: FetchLike,
  confirmWithGet: (status: number) => boolean = (): boolean => false,
): Promise<CheckOutcome> {
  try {
    const status = await statusOf(url, "HEAD", f);
    if (status !== 405 && status !== 501 && !confirmWithGet(status)) return { status };
  } catch (err) {
    if (isTimeout(err)) return { error: "timed out" };
  }
  try {
    return { status: await statusOf(url, "GET", f) };
  } catch (err) {
    return { error: isTimeout(err) ? "timed out" : "unreachable" };
  }
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapLimit<T, R>(items: ReadonlyArray<T>, limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export class WaybackError extends Error {}

/**
 * Archived URLs of a domain (its apex and every subdomain, www. included) that
 * once answered 200. Goes through vetting's shared Wayback pacer and capped
 * reader (CDX_MAX_BYTES), so a backlinks run and a vetting job never hit the
 * Wayback Machine in bursts.
 */
export async function waybackUrls(host: string, f: FetchLike): Promise<OldUrl[]> {
  const params = new URLSearchParams({
    url: apexOf(host),
    matchType: "domain",
    output: "json",
    fl: "original",
    filter: "statuscode:200",
    collapse: "urlkey",
    limit: String(WAYBACK_LIMIT),
  });
  const url = `https://web.archive.org/cdx/search/cdx?${params.toString()}`;
  const res = await paced(() => httpGet(url, WAYBACK_TIMEOUT_MS, CDX_MAX_BYTES, f));
  // httpGet never throws: a network error or timeout is status 0.
  if (res.status === 0) throw new WaybackError("unreachable");
  if (res.status < 200 || res.status >= 300) throw new WaybackError(String(res.status));
  let rows: unknown;
  try {
    rows = JSON.parse(bodyText(res));
  } catch {
    throw new WaybackError("unreadable answer");
  }
  if (!Array.isArray(rows)) throw new WaybackError("unreadable answer");
  // The first row is the header (["original"]).
  return rows
    .slice(1)
    .map((r) => (Array.isArray(r) ? r[0] : undefined))
    .filter((u): u is string => typeof u === "string" && u !== "")
    .map((url) => ({ url, ref_domains: null }));
}

function apexOf(host: string): string {
  return normalizeHost(host).replace(/^www\./, "");
}

/** filterJunk gives URL hosts without `www.`; compare against the apex. */
function onHost(urlHost: string | null, apex: string): boolean {
  return urlHost === null || urlHost === apex || urlHost.endsWith(`.${apex}`);
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function hasComma(path: string): boolean {
  return /,|%2c/i.test(path);
}

function sourceReason(outcome: CheckOutcome): { alone: boolean; reason: string } {
  if ("error" in outcome) return { alone: false, reason: `source check ${outcome.error}` };
  const s = outcome.status;
  if (s >= 200 && s < 300) return { alone: true, reason: `real page on the new site (${s})` };
  if (s >= 300 && s < 400) return { alone: true, reason: `already redirects on the new site (${s})` };
  return { alone: false, reason: `source returned ${s}, not 404` };
}

function countDrop(summary: Record<string, DropCount>, reason: string, url: string): void {
  const entry = (summary[reason] ??= { count: 0, examples: [] });
  entry.count += 1;
  if (entry.examples.length < EXAMPLES_PER_REASON) entry.examples.push(url);
}

/** Keep the first LIST_CAP entries; note how many more there were. */
function capList<T>(list: T[], name: string, notes: string[]): T[] {
  if (list.length <= LIST_CAP) return list;
  notes.push(`${name}: +${list.length - LIST_CAP} more not listed`);
  return list.slice(0, LIST_CAP);
}

interface SourceChecks {
  /** null = never checked (the budget ran out first). */
  outcomes: Array<CheckOutcome | null>;
  stoppedBecause: string | null;
}

/**
 * Check sources, CHECK_CONCURRENCY at a time, until the time budget runs out
 * or MAX_TIMEOUTS_IN_A_ROW checks time out in a row. Checks already running
 * finish; nothing new starts.
 */
async function checkSources(
  urls: ReadonlyArray<string>,
  f: FetchLike,
  now: () => number,
  budgetMs: number,
): Promise<SourceChecks> {
  const outcomes = new Array<CheckOutcome | null>(urls.length).fill(null);
  const deadline = now() + budgetMs;
  let next = 0;
  let timeoutsInARow = 0;
  let stoppedBecause: string | null = null;
  const worker = async (): Promise<void> => {
    while (next < urls.length && stoppedBecause === null) {
      if (now() >= deadline) {
        stoppedBecause = `after ${Math.round(budgetMs / 60_000)} minutes`;
        break;
      }
      const i = next++;
      // A redirect is only written for a confirmed 404, so a HEAD 404 is re-checked with GET.
      const outcome = await checkStatus(urls[i]!, f, (status) => status === 404);
      outcomes[i] = outcome;
      if ("error" in outcome && outcome.error === "timed out") {
        timeoutsInARow += 1;
        if (timeoutsInARow >= MAX_TIMEOUTS_IN_A_ROW && stoppedBecause === null) {
          stoppedBecause = `after ${MAX_TIMEOUTS_IN_A_ROW} timeouts in a row`;
        }
      } else {
        timeoutsInARow = 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CHECK_CONCURRENCY, urls.length) }, worker));
  return { outcomes, stoppedBecause };
}

export interface BuildDeps {
  fetch?: FetchLike;
  /** Clock for the time budget (tests). */
  now?: () => number;
  budgetMs?: number;
}

export async function buildSiteRedirects(
  site: BacklinkSite,
  oldUrls: ReadonlyArray<OldUrl> | undefined,
  deps: BuildDeps = {},
): Promise<SiteBacklinkResult> {
  const f: FetchLike = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = deps.now ?? Date.now;
  const host = normalizeHost(site.host);
  const apex = apexOf(host);
  const result: SiteBacklinkResult = {
    host,
    source: oldUrls ? "backlinks" : "wayback",
    review: [],
    left_as_404: [],
    left_alone: [],
    dropped_summary: {},
    unchecked: [],
    notes: [],
  };

  let input: ReadonlyArray<OldUrl>;
  if (oldUrls) {
    input = oldUrls;
  } else {
    try {
      input = await waybackUrls(host, f);
    } catch (err) {
      const why = err instanceof WaybackError ? err.message : "unreachable";
      result.notes.push(
        `The Wayback Machine didn't answer (${why}), so no old URLs were checked for ${host}. Run it again later or pass old_urls.`,
      );
      return result;
    }
    result.notes.push(WAYBACK_NOTE);
  }

  // 1. Junk and other domains: counted, not listed.
  const { keep, dropped } = filterJunk(input);
  for (const d of dropped) countDrop(result.dropped_summary, d.reason, d.url);
  let candidates = keep.filter((k) => {
    if (onHost(k.host, apex)) return true;
    countDrop(result.dropped_summary, `not on ${apex}`, k.url);
    return false;
  });
  if (candidates.length > MAX_URLS_PER_SITE) {
    result.notes.push(`Only the first ${MAX_URLS_PER_SITE} of ${candidates.length} old URLs were checked.`);
    candidates = candidates.slice(0, MAX_URLS_PER_SITE);
  }

  // A comma can't go in the CSV safely; a person adds those by hand.
  // Published articles and the homepage are real pages, whatever the check says.
  const articlePaths = new Set(site.articles.map((a) => `/${a.slug}`));
  candidates = candidates.filter((k) => {
    const p = trimSlash(k.path);
    if (hasComma(k.path)) {
      result.left_as_404.push({ host, url: k.url, reason: "comma in path, add by hand" });
      return false;
    }
    if (p === "/") {
      result.left_alone.push({ host, url: k.url, reason: "real page on the new site (homepage)" });
      return false;
    }
    if (articlePaths.has(p)) {
      result.left_alone.push({ host, url: k.url, reason: "real page on the new site (article)" });
      return false;
    }
    return true;
  });

  // 2. Sources: only a confirmed 404 is redirected.
  const { outcomes, stoppedBecause } = await checkSources(
    candidates.map((k) => `https://${host}${k.path}`),
    f,
    now,
    deps.budgetMs ?? SOURCE_BUDGET_MS,
  );
  const notFound = candidates.filter((k, i) => {
    const outcome = outcomes[i];
    if (outcome === null || outcome === undefined) {
      result.unchecked.push(k.url);
      return false;
    }
    if ("status" in outcome && outcome.status === 404) return true;
    const { alone, reason } = sourceReason(outcome);
    (alone ? result.left_alone : result.left_as_404).push({ host, url: k.url, reason });
    return false;
  });
  if (stoppedBecause !== null) {
    result.notes.push(
      `Stopped checking ${host} ${stoppedBecause}: ${result.unchecked.length} old URLs were not checked and are not redirected (listed in unchecked). Run it again later for those.`,
    );
  }

  // 3. Targets.
  const picked = notFound.map((k) => ({ k, target: pickTarget(k.path, site) }));

  // 4. Each distinct target must answer exactly 200 to GET (a HEAD 200 is confirmed too:
  // there is one check per distinct target, so it costs little).
  const targets = [...new Set(picked.map((p) => p.target.to))];
  const targetChecks = await mapLimit(targets, CHECK_CONCURRENCY, (to) =>
    checkStatus(targetUrl(host, to), f, () => true),
  );
  const targetOk = new Map(targets.map((to, i) => [to, targetChecks[i]!]));

  for (const { k, target } of picked) {
    const outcome = targetOk.get(target.to)!;
    if (trimSlash(k.path) === trimSlash(target.to)) {
      result.left_as_404.push({ host, url: k.url, reason: "target is the same page" });
      continue;
    }
    if (!("status" in outcome) || outcome.status !== 200) {
      const got = "status" in outcome ? String(outcome.status) : outcome.error;
      result.left_as_404.push({ host, url: k.url, reason: `target ${target.to} returned ${got}, not 200` });
      continue;
    }
    result.review.push({
      host,
      from: k.path,
      to: target.to,
      match: target.match,
      score: target.score,
      ref_domains: k.ref_domains,
      ...(oldUrls ? {} : { note: WAYBACK_NOTE }),
    });
  }

  result.left_as_404 = capList(result.left_as_404, "left_as_404", result.notes);
  result.left_alone = capList(result.left_alone, "left_alone", result.notes);
  result.unchecked = capList(result.unchecked, "unchecked", result.notes);
  return result;
}

export interface BacklinkJobResult {
  review: ReviewRow[];
  left_as_404: LeftRow[];
  left_alone: LeftRow[];
  /** Per host: junk and other-domain URLs counted per reason. */
  dropped_summary: Record<string, Record<string, DropCount>>;
  unchecked: Array<{ host: string; url: string }>;
  notes: Array<{ host: string; note: string }>;
  /** Cloudflare Bulk Redirects upload file for the review rows (the person uploads it). */
  csv: string;
}

export function combineSiteResults(sites: ReadonlyArray<SiteBacklinkResult>): BacklinkJobResult {
  const review = sites.flatMap((s) => s.review);
  return {
    review,
    left_as_404: sites.flatMap((s) => s.left_as_404),
    left_alone: sites.flatMap((s) => s.left_alone),
    dropped_summary: Object.fromEntries(
      sites.filter((s) => Object.keys(s.dropped_summary).length > 0).map((s) => [s.host, s.dropped_summary]),
    ),
    unchecked: sites.flatMap((s) => s.unchecked.map((url) => ({ host: s.host, url }))),
    notes: sites.flatMap((s) => s.notes.map((note) => ({ host: s.host, note }))),
    csv: toCloudflareCsv(review),
  };
}
