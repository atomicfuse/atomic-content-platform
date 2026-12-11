/**
 * Cloudflare Bulk Redirects upload file. The person uploads it by hand; this
 * code never writes to Cloudflare.
 *
 * Exact format (same as the 2026-12-01/07/08 files): no header, 7 columns
 *   source,target,301,FALSE,TRUE,FALSE,FALSE
 * = source (no scheme), target (full https URL), status, preserve query string,
 * include subdomains (covers www.), subpath matching, preserve path suffix.
 * Each path appears with and without a trailing slash; a file name (.html,
 * .htm, .pdf, .php, .asp, .aspx) appears once, plus its slash form only when
 * that was the recorded source. `&` in a target is written as `%26` (each
 * target path segment is percent-encoded).
 */

export interface RedirectRow {
  host: string;
  /** Old path, e.g. `/home` or `/a/b.html`. */
  from: string;
  /** New path on the same host (e.g. `/category/desserts-&-baking`), or a full https URL. */
  to: string;
}

const FILE_NAME = /\.(html?|pdf|php|aspx?)$/i;
const FLAGS = "301,FALSE,TRUE,FALSE,FALSE";

/**
 * `https://X.com/` -> `x.com`. A `www.` stays: the site's custom domain is used
 * exactly as stored.
 */
export function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "");
}

/** encodeURIComponent, plus the few characters it leaves alone (`!'()*`). */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The exact target URL written to the CSV (and the one that must answer 200).
 * A path is raw (e.g. `/category/desserts-&-baking`, from `topicSlug`), so each
 * segment is encoded: `&` -> `%26`, `?` -> `%3F`, `'` -> `%27`. A full URL is
 * taken as already encoded; only `&` is rewritten, as the CSV format requires.
 */
export function targetUrl(host: string, to: string): string {
  if (/^https?:\/\//i.test(to)) return to.replace(/&/g, "%26");
  const path = (to.startsWith("/") ? to : `/${to}`).split("/").map(encodeSegment).join("/");
  return `https://${normalizeHost(host)}${path}`;
}

/**
 * The source paths to list for one old path. Both `/x` and `/x/` are listed
 * because an old backlink may use either, and the new site answers both the
 * same way: the site-worker leaves Astro's `trailingSlash` at its default,
 * "ignore" (packages/site-worker/astro.config.*), so neither form is a
 * different page we could shadow.
 */
export function sourceForms(from: string): string[] {
  const path = from.startsWith("/") ? from : `/${from}`;
  const base = path.replace(/\/+$/, "");
  if (base === "") return ["/"];
  if (FILE_NAME.test(base)) return base === path ? [base] : [base, `${base}/`];
  return [base, `${base}/`];
}

/**
 * A row whose source path contains a comma is skipped: it can't be written to
 * this CSV safely. `buildSiteRedirects` reports those as "comma in path, add by
 * hand" before they get here.
 */
export function toCloudflareCsv(rows: ReadonlyArray<RedirectRow>): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const row of rows) {
    if (row.from.includes(",")) continue;
    const host = normalizeHost(row.host);
    const target = targetUrl(host, row.to);
    for (const from of sourceForms(row.from)) {
      const source = `${host}${from}`;
      if (seen.has(source)) continue;
      seen.add(source);
      lines.push(`${source},${target},${FLAGS}`);
    }
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}
