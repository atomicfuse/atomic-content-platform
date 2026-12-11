import { bodyText, httpGet, sleep } from "./http";
import { RED_FLAG_PATTERNS } from "./red-flags";

/**
 * The Wayback Machine part of the skill's vet_domains.py: the full archived
 * URL list scanned for spam pages, and the homepage title for each year.
 * The Wayback Machine rate-limits, so requests go one at a time with pauses.
 */

/** Every Wayback request waits this long after the previous one finished (across all jobs). */
export const WAYBACK_PACE_MS = 5_000;
/** Only the most recent yearly snapshots are read. */
export const MAX_SNAPSHOTS = 30;
/** Cap for a CDX (archived URL list) answer. Shared with the backlinks Wayback fallback. */
export const CDX_MAX_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_MAX_BYTES = 1024 * 1024;
/** A failed CDX call waits 15 s, 30 s, 45 s between its 4 tries (as the script does). */
export const CDX_RETRY_MS = 15_000;
const CDX_ATTEMPTS = 4;
const CDX_TIMEOUT_MS = 120_000;
const SNAPSHOT_TIMEOUT_MS = 45_000;
const MAX_TITLE_CHARS = 110;
/** Example URLs kept per kind (all are counted). */
const KEEP = { drug: 15, keyword: 15, cjk: 10 } as const;
/** Each kept example URL is cut to this many characters (they are stored in the job). */
export const MAX_EXAMPLE_URL_CHARS = 300;

export type UrlFlagReason = "drug / knock-off page" | "adult / gambling / spam word" | "Chinese / Japanese / Korean page";

export interface UrlCounts {
  drug_or_knockoff: number;
  keyword: number;
  cjk: number;
}

export interface YearTitle {
  year: number;
  title: string;
  red_flag: boolean;
}

export interface WaybackScan {
  /** False when the archived URL list couldn't be read (Wayback down or rate-limiting). */
  available: boolean;
  /** How many archived URLs the domain has. */
  urls: number;
  /** Example URLs that need a look, with why. */
  flagged: Array<{ url: string; reason: UrlFlagReason }>;
  counts: UrlCounts;
  titles: YearTitle[];
  /** False when the yearly snapshot list couldn't be read. */
  titles_available: boolean;
  /** Snapshots that didn't answer 200 (including timeouts): their titles are missing. */
  failed_snapshots: number;
}

// One limiter for the whole process, so concurrent jobs don't hit the Wayback Machine in bursts.
let paceChain: Promise<void> = Promise.resolve();
let lastWaybackEnd = 0;

/**
 * Run one Wayback request after the previous one (from any job) finished
 * WAYBACK_PACE_MS ago. Shared by vetting and the backlinks Wayback fallback.
 */
export function paced<T>(request: () => Promise<T>): Promise<T> {
  const run = paceChain.then(async () => {
    const wait = lastWaybackEnd + WAYBACK_PACE_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await request();
    } finally {
      lastWaybackEnd = Date.now();
    }
  });
  paceChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Test helper: forget the limiter's state. */
export function resetWaybackPacerForTests(): void {
  paceChain = Promise.resolve();
  lastWaybackEnd = 0;
}

/** Lenient percent-decoding like Python's `unquote`: bad sequences never throw. */
function unquote(s: string): string {
  return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    return new TextDecoder("utf-8").decode(bytes);
  });
}

/** At most MAX_EXAMPLE_URL_CHARS characters (whole code points). */
function cutUrl(url: string): string {
  return url.length <= MAX_EXAMPLE_URL_CHARS ? url : Array.from(url).slice(0, MAX_EXAMPLE_URL_CHARS).join("");
}

/** Scan archived URLs for spam pages the domain itself hosted. */
export function scanUrls(urls: string[]): { flagged: WaybackScan["flagged"]; counts: UrlCounts } {
  const drugs: string[] = [];
  const bad: string[] = [];
  const cjk: string[] = [];
  for (const u of urls) {
    const uu = unquote(u);
    const at = uu.indexOf("://");
    const path = at >= 0 ? uu.slice(at + 3) : uu;
    // Skip long random tokens (base64 parking params) that cause false hits.
    const joined = path
      .split(/[/?&=#.]/)
      .filter((s) => Array.from(s).length <= 40)
      .join(" ");
    if (RED_FLAG_PATTERNS.urlDrugOrKnockoff.test(path)) drugs.push(uu);
    else if (RED_FLAG_PATTERNS.urlBadWord.test(joined)) bad.push(uu);
    if (RED_FLAG_PATTERNS.cjk.test(uu)) cjk.push(uu);
  }
  return {
    flagged: [
      ...drugs.slice(0, KEEP.drug).map((url) => ({ url: cutUrl(url), reason: "drug / knock-off page" as const })),
      ...bad.slice(0, KEEP.keyword).map((url) => ({ url: cutUrl(url), reason: "adult / gambling / spam word" as const })),
      ...cjk.slice(0, KEEP.cjk).map((url) => ({ url: cutUrl(url), reason: "Chinese / Japanese / Korean page" as const })),
    ],
    counts: { drug_or_knockoff: drugs.length, keyword: bad.length, cjk: cjk.length },
  };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
  mdash: "—", ndash: "–", hellip: "…", laquo: "«", raquo: "»", middot: "·", bull: "•",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

function unescapeHtml(s: string): string {
  return s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const cp = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** The page's charset from the Content-Type header or a <meta> tag, if any. */
function charsetOf(body: Uint8Array, contentType: string | null): string | null {
  const header = contentType?.match(/charset=["']?([\w-]+)/i)?.[1];
  if (header) return header;
  const head = new TextDecoder("latin1").decode(body.subarray(0, 4096));
  return head.match(/<meta[^>]+charset=["']?\s*([\w-]+)/i)?.[1] ?? null;
}

function decodePage(body: Uint8Array, contentType: string | null): string {
  const charset = charsetOf(body, contentType);
  if (charset) {
    try {
      return new TextDecoder(charset).decode(body);
    } catch {
      // Unknown label: fall back to UTF-8.
    }
  }
  return new TextDecoder("utf-8").decode(body);
}

/** The page's <title>, unescaped and cut to 110 characters, or "(no title)". */
export function extractTitle(body: Uint8Array, contentType: string | null): string {
  const m = decodePage(body, contentType).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return "(no title)";
  return Array.from(unescapeHtml(m[1] ?? "").trim()).slice(0, MAX_TITLE_CHARS).join("");
}

/** The script's yearly-title rule: any CJK character, or a gambling / adult word. */
export function isRedTitle(title: string): boolean {
  return RED_FLAG_PATTERNS.cjk.test(title) || RED_FLAG_PATTERNS.titleRed.test(title);
}

/** One CDX query, retried; null when the Wayback Machine never answered properly. */
async function cdx(params: string): Promise<string[] | null> {
  const url = `https://web.archive.org/cdx/search/cdx?${params}`;
  for (let attempt = 0; attempt < CDX_ATTEMPTS; attempt += 1) {
    const res = await paced(() => httpGet(url, CDX_TIMEOUT_MS, CDX_MAX_BYTES));
    const text = bodyText(res);
    if (res.status === 200 && !text.slice(0, 200).toLowerCase().includes("<html")) {
      return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    }
    if (attempt < CDX_ATTEMPTS - 1) await sleep(CDX_RETRY_MS * (attempt + 1));
  }
  return null;
}

/** The homepage title for each year the Wayback Machine has a 200 snapshot (the last 30), one fetch at a time. */
async function yearTitles(domain: string): Promise<Pick<WaybackScan, "titles" | "titles_available" | "failed_snapshots">> {
  const list = await cdx(`url=${domain}/&fl=timestamp&collapse=timestamp:4&filter=statuscode:200`);
  const stamps = (list ?? []).filter((ts) => /^\d{4,14}$/.test(ts)).slice(-MAX_SNAPSHOTS);
  const titles: YearTitle[] = [];
  let failed = 0;
  for (const ts of stamps) {
    const res = await paced(() =>
      httpGet(`https://web.archive.org/web/${ts}id_/http://${domain}/`, SNAPSHOT_TIMEOUT_MS, SNAPSHOT_MAX_BYTES),
    );
    if (res.status !== 200) {
      failed += 1;
      continue;
    }
    const title = extractTitle(res.body, res.contentType);
    titles.push({ year: Number(ts.slice(0, 4)), title, red_flag: isRedTitle(title) });
  }
  return { titles, titles_available: list !== null, failed_snapshots: failed };
}

export async function scanWayback(domain: string): Promise<WaybackScan> {
  const urls = await cdx(`url=${domain}/*&fl=original&collapse=urlkey&limit=20000`);
  const { flagged, counts } = urls ? scanUrls(urls) : { flagged: [], counts: { drug_or_knockoff: 0, keyword: 0, cjk: 0 } };
  const titles = await yearTitles(domain);
  return { available: urls !== null, urls: urls?.length ?? 0, flagged, counts, ...titles };
}
