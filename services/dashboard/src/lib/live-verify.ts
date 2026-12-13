/**
 * Checks that a live site answers on its custom domain: the homepage, one
 * published article, one category page and the analytics island. Used by the
 * MCP `verify_live` tool. Every fetch gives up after 10 s and runs in two
 * waves (homepage/pages, then the island and the Grid story), so one call
 * takes at most ~20 s.
 *
 * URL shapes come from packages/site-worker:
 * - Modern sites: articles at `/<slug>` (pages/[slug]), categories at
 *   `/category/<topicSlug(topic)>` (lib/authors.ts `topicSlug`, mirrored in
 *   `@/lib/topic-match`).
 * - Grid sites (`theme.template: grid`, rewritten to pages/grid/* by
 *   lib/grid/route.ts): stories at `/story/<sourceSiteId>/<slug>`
 *   (pages/grid/story/[sourceSiteId]/[slug].astro), topic pages at
 *   `/topic/<slug>` (lib/grid/nav.ts `buildPills`, slug from
 *   lib/grid/normalize.ts, mirrored in `@/lib/grid-slugs`), and the story
 *   pool at `/api/pool` (pages/grid/api/pool.ts).
 */
import { topicSlug } from "@/lib/topic-match";

export const LIVE_FETCH_TIMEOUT_MS = 10_000;
/** Bodies are read up to this many bytes; the rest is cancelled (the dashboard has an OOM history). */
export const LIVE_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** Added to every failed GA check: the expected id comes from the staging config, not from production. */
export const GA_STAGING_NOTE =
  "(GA id read from the staging config; publish pending changes first if you just changed it)";

export type LiveCheckName = "homepage" | "article" | "category" | "ga" | "www" | "en";

export interface LiveCheck {
  name: LiveCheckName;
  url: string;
  ok: boolean;
  /** HTTP status of the final response; null when nothing was fetched or the fetch failed. */
  status: number | null;
  note?: string;
}

export interface LiveVerifyResult {
  checks: LiveCheck[];
  all_ok: boolean;
  /**
   * `www.<domain>` and `en.<domain>` load. Shown for information: they don't
   * count towards `all_ok` (older sites may not have them).
   */
  hostnames: LiveCheck[];
}

interface LiveVerifyBase {
  /** The site's custom domain, e.g. wagnotes.com. */
  customDomain: string;
  /** The site's GA4 measurement id (own or inherited), or null when it has none. */
  ga4: string | null;
}

export interface ModernVerifyInput extends LiveVerifyBase {
  template: "modern";
  /** Slug of one published article (the newest), or null when the site has none. */
  articleSlug: string | null;
  /** Display name of one menu topic (the first), or null when the site has none. */
  topic: string | null;
}

export interface GridVerifyInput extends LiveVerifyBase {
  template: "grid";
  /** Slug of one Grid topic pill (the first), or null when the Grid has no topics. */
  topicSlug: string | null;
}

export type LiveVerifyInput = ModernVerifyInput | GridVerifyInput;

/**
 * The PixelLoader server-island URL in a page, as Astro 6 renders
 * `<PixelLoader server:defer />` (astro/dist/runtime/server/render/server-islands.js):
 * a module script `fetch('/_server-islands/PixelLoader?e=…&p=…&s=…', { headers })`
 * plus a `<link rel="preload" as="fetch" href="…">` with the same URL. The
 * island has no props, so Astro always uses this GET form. Returns the URL as
 * written (usually a path), or null when the page has no PixelLoader island.
 */
export function findPixelLoaderIslandUrl(html: string): string | null {
  const inScript = /fetch\(\s*(['"])([^'"]*\/_server-islands\/PixelLoader[^'"]*)\1/.exec(html);
  const inPreload = /href=(["'])([^"']*\/_server-islands\/PixelLoader[^"']*)\1/.exec(html);
  const raw = inScript?.[2] ?? inPreload?.[2];
  return raw ? raw.replace(/&amp;/g, "&") : null;
}

/** True when `text` carries `id` as a whole id (G-ABC123 doesn't match inside G-ABC1234). */
export function containsGaId(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text);
}

/** True when `host` is the custom domain or one of its subdomains (e.g. www). */
function onSite(host: string, customDomain: string): boolean {
  const h = host.toLowerCase();
  const d = customDomain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/**
 * Read at most `maxBytes` of a response body, cancelling the stream at the
 * cap. `truncated` is true when the body was longer than the cap.
 */
export async function readCappedText(
  res: Response,
  maxBytes: number = LIVE_BODY_MAX_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - total;
    if (value.byteLength > room) {
      text += decoder.decode(value.subarray(0, room), { stream: true });
      await reader.cancel().catch(() => undefined);
      return { text: text + decoder.decode(), truncated: true };
    }
    total += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  return { text: text + decoder.decode(), truncated: false };
}

interface Fetched {
  status: number | null;
  body: string | null;
  /** The body was longer than LIVE_BODY_MAX_BYTES; `body` holds the first part. */
  truncated?: boolean;
  /** True when a redirect took the request to another host. */
  offSite: boolean;
  note?: string;
}

const OFF_SITE_NOTE = "redirected off-site";

async function fetchWithTimeout(url: string, customDomain: string, readBody: boolean): Promise<Fetched> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIVE_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { accept: "text/html,application/json" },
    });
    // `url` is the final URL after redirects (empty for a synthetic Response).
    let offSite = false;
    if (res.url) {
      try {
        offSite = !onSite(new URL(res.url).hostname, customDomain);
      } catch {
        offSite = true;
      }
    }
    if (offSite || !readBody) {
      await res.body?.cancel().catch(() => undefined);
      return {
        status: res.status,
        body: null,
        offSite,
        ...(offSite ? { note: `${OFF_SITE_NOTE} (${res.url})` } : {}),
      };
    }
    // The body read is covered by the same timeout, and capped.
    const { text, truncated } = await readCappedText(res);
    return { status: res.status, body: text, offSite: false, ...(truncated ? { truncated: true } : {}) };
  } catch {
    const note = controller.signal.aborted
      ? `No answer within ${LIVE_FETCH_TIMEOUT_MS / 1000} s`
      : "Couldn't connect";
    return { status: null, body: null, offSite: false, note };
  } finally {
    clearTimeout(timer);
  }
}

function fetchedOk(r: Fetched): boolean {
  return !r.offSite && r.status !== null && r.status >= 200 && r.status < 300;
}

function toCheck(name: LiveCheckName, url: string, r: Fetched): LiveCheck {
  return { name, url, ok: fetchedOk(r), status: r.status, ...(r.note ? { note: r.note } : {}) };
}

function missing(name: LiveCheckName, url: string, note: string): LiveCheck {
  return { name, url, ok: false, status: null, note };
}

/** The island URL on the site's own host, or null (absent, or pointing elsewhere). */
function islandUrlOnSite(html: string, origin: string): string | null {
  const raw = findPixelLoaderIslandUrl(html);
  if (!raw) return null;
  try {
    const url = new URL(raw, `${origin}/`);
    return url.origin === origin ? url.toString() : null;
  } catch {
    return null;
  }
}

function gaFailed(url: string, status: number | null, note: string): LiveCheck {
  return { name: "ga", url, ok: false, status, note: `${note} ${GA_STAGING_NOTE}` };
}

async function gaCheck(homepage: Fetched, origin: string, input: LiveVerifyInput): Promise<LiveCheck> {
  const fallbackUrl = `${origin}/_server-islands/PixelLoader`;
  if (!fetchedOk(homepage) || homepage.body === null) {
    return gaFailed(fallbackUrl, null, "The homepage didn't load, so the analytics island wasn't checked.");
  }
  const url = islandUrlOnSite(homepage.body, origin);
  if (!url) return gaFailed(fallbackUrl, null, "The homepage has no PixelLoader island.");
  if (!input.ga4) return gaFailed(url, null, "This site has no GA4 id set, at site or group level.");
  const r = await fetchWithTimeout(url, input.customDomain, true);
  if (!fetchedOk(r) || r.body === null) {
    return gaFailed(url, r.status, r.note ?? "The analytics island didn't load.");
  }
  if (!containsGaId(r.body, input.ga4)) {
    return gaFailed(url, r.status, `The analytics island doesn't include ${input.ga4}.`);
  }
  return { name: "ga", url, ok: true, status: r.status };
}

interface PoolItem {
  site?: unknown;
  slug?: unknown;
  kind?: unknown;
}

/** The first network story in the Grid's pool (feed order), checked at `/story/<site>/<slug>`. */
async function gridStoryCheck(origin: string, customDomain: string): Promise<LiveCheck> {
  const poolUrl = `${origin}/api/pool`;
  const pool = await fetchWithTimeout(poolUrl, customDomain, true);
  if (!fetchedOk(pool) || pool.body === null) {
    return { ...toCheck("article", poolUrl, pool), note: pool.note ?? "Couldn't read the Grid's story pool" };
  }
  let items: PoolItem[] = [];
  try {
    const parsed = JSON.parse(pool.body) as { items?: unknown };
    items = Array.isArray(parsed.items) ? (parsed.items as PoolItem[]) : [];
  } catch {
    const note = pool.truncated ? "response too large" : "The Grid's story pool isn't valid JSON";
    return { name: "article", url: poolUrl, ok: false, status: pool.status, note };
  }
  const usable = (i: PoolItem): boolean =>
    typeof i.site === "string" && i.site !== "" && typeof i.slug === "string" && i.slug !== "";
  // Prefer a network story; a Grid whose pool holds only Content Aggregator
  // stories (kind "external", site "aggregator") is checked on one of those,
  // which are served at /story/aggregator/<slug>.
  const story = items.find((i) => i.kind !== "external" && usable(i)) ?? items.find(usable);
  if (!story) return missing("article", poolUrl, "The Grid has no stories to check");
  const url = `${origin}/story/${encodeURIComponent(String(story.site))}/${encodeURIComponent(String(story.slug))}`;
  return pageCheck("article", url, customDomain);
}

async function pageCheck(name: LiveCheckName, url: string, customDomain: string): Promise<LiveCheck> {
  return toCheck(name, url, await fetchWithTimeout(url, customDomain, false));
}

function categoryCheck(input: LiveVerifyInput, origin: string): Promise<LiveCheck> {
  if (input.template === "grid") {
    return input.topicSlug
      ? pageCheck("category", `${origin}/topic/${encodeURIComponent(input.topicSlug)}`, input.customDomain)
      : Promise.resolve(missing("category", `${origin}/topic/`, "The Grid has no topics"));
  }
  return input.topic
    ? pageCheck("category", `${origin}/category/${encodeURIComponent(topicSlug(input.topic))}`, input.customDomain)
    : Promise.resolve(missing("category", `${origin}/category/`, "The site has no menu topics"));
}

function articleCheck(input: LiveVerifyInput, origin: string): Promise<LiveCheck> {
  if (input.template === "grid") return gridStoryCheck(origin, input.customDomain);
  return input.articleSlug
    ? pageCheck("article", `${origin}/${encodeURIComponent(input.articleSlug)}`, input.customDomain)
    : Promise.resolve(missing("article", `${origin}/`, "No published article to check"));
}

/** Run the four live checks for one site. Never throws for a failed fetch. */
export async function verifyLiveSite(input: LiveVerifyInput): Promise<LiveVerifyResult> {
  const origin = `https://${input.customDomain}`;
  const homepageUrl = `${origin}/`;

  const wwwUrl = `https://www.${input.customDomain}/`;
  const enUrl = `https://en.${input.customDomain}/`;

  const [homepage, article, category, www, en] = await Promise.all([
    fetchWithTimeout(homepageUrl, input.customDomain, true),
    articleCheck(input, origin),
    categoryCheck(input, origin),
    pageCheck("www", wwwUrl, input.customDomain),
    pageCheck("en", enUrl, input.customDomain),
  ]);
  const ga = await gaCheck(homepage, origin, input);
  const checks = [toCheck("homepage", homepageUrl, homepage), article, category, ga];
  return { checks, all_ok: checks.every((c) => c.ok), hostnames: [www, en] };
}
