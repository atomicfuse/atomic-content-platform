/**
 * Backlink junk filter: the old URLs that are never worth a redirect.
 * Rules come from the December 2026 backlink runs
 * (docs/plans/2026-12-08-new-domains-backlink-301-map.md, "Left as 404 on purpose").
 */

export interface OldUrl {
  url: string;
  /** Referring domains from the backlink export; null when unknown (Wayback fallback). */
  ref_domains: number | null;
}

export interface KeptUrl extends OldUrl {
  /** The URL's path as given (percent-encoded, trailing slash kept). */
  path: string;
  /** Host without `www.`, or null when only a path was given. */
  host: string | null;
}

export interface DroppedUrl {
  url: string;
  reason: string;
}

/** Longer URLs are dropped (keeps the job small; real backlink URLs are far shorter). */
export const MAX_URL_LENGTH = 500;

const IMAGE = /\.(jpe?g|png|gif|webp|svg|ico)$/i;
const TRACKING_PARAM = /^(utm_.*|nomobile|collcc|fbclid|gclid)$/i;
const PLACEHOLDER_ORIGIN = "http://placeholder.invalid";

/** Parse a full URL, a scheme-less URL (`x.com/a`) or a bare path (`/a`). */
function parse(raw: string): { url: URL; hasHost: boolean } | null {
  const text = raw.trim();
  if (text === "" || /\s/.test(text)) return null;
  try {
    if (text.startsWith("/")) return { url: new URL(text, PLACEHOLDER_ORIGIN), hasHost: false };
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname.includes(".")) return null;
    return { url, hasHost: true };
  } catch {
    return null;
  }
}

function junkReason(url: URL): string | null {
  const params = [...url.searchParams.keys()];
  if (params.includes("s")) return "site search URL";
  if (params.some((p) => TRACKING_PARAM.test(p))) return "tracking URL";
  if (url.search !== "") return "query-string URL";

  const segments = url.pathname.split("/").filter((s) => s !== "");
  const last = (segments[segments.length - 1] ?? "").toLowerCase();
  if (IMAGE.test(last)) return "image file";
  if (last === "robots.txt") return "robots.txt";
  if (segments.some((s) => s.toLowerCase() === "wp-login.php")) return "WordPress login";
  if (segments.some((s) => s.toLowerCase() === "feed")) return "feed URL";
  return null;
}

/**
 * Split old URLs into the ones worth checking and the junk (with the reason).
 * Drops: no referring domains, `?s=` searches, tracking or other query-string
 * URLs, images, robots.txt, wp-login.php, feeds and URLs over 500 characters.
 * A path given twice (http and https, with and without www., with and without
 * a trailing slash) is kept once, with the higher referring-domain count.
 */
export function filterJunk(urls: ReadonlyArray<OldUrl>): { keep: KeptUrl[]; dropped: DroppedUrl[] } {
  const keep: KeptUrl[] = [];
  const dropped: DroppedUrl[] = [];
  const byKey = new Map<string, KeptUrl>();

  for (const item of urls) {
    if (item.ref_domains === 0) {
      dropped.push({ url: item.url, reason: "no referring domains" });
      continue;
    }
    if (item.url.length > MAX_URL_LENGTH) {
      dropped.push({ url: item.url.slice(0, 100), reason: "URL too long" });
      continue;
    }
    const parsed = parse(item.url);
    if (!parsed) {
      dropped.push({ url: item.url, reason: "not a URL" });
      continue;
    }
    const reason = junkReason(parsed.url);
    if (reason) {
      dropped.push({ url: item.url, reason });
      continue;
    }
    const host = parsed.hasHost ? parsed.url.hostname.toLowerCase().replace(/^www\./, "") : null;
    const path = parsed.url.pathname;
    // `/x` and `/x/` are one page (the site serves both the same way).
    const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
    const key = `${host ?? ""}${trimmed}`;
    const seen = byKey.get(key);
    if (seen) {
      if (item.ref_domains !== null && (seen.ref_domains === null || item.ref_domains > seen.ref_domains)) {
        seen.ref_domains = item.ref_domains;
      }
      // Keep the slash form if either had it, so a file name's recorded `x.html/` still gets its CSV line.
      if (path.endsWith("/") && !seen.path.endsWith("/")) seen.path = path;
      continue;
    }
    const kept: KeptUrl = { url: item.url, ref_domains: item.ref_domains, path, host };
    byKey.set(key, kept);
    keep.push(kept);
  }
  return { keep, dropped };
}
