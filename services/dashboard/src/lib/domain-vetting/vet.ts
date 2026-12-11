import { checkRdap, type RdapStatus } from "./rdap";
import { checkSafeBrowsing, type SafeBrowsingResult } from "./safe-browsing";
import { checkDnsbl, isBlacklisted, SURBL_UNKNOWN, type DnsblResult } from "./dnsbl";
import { scanWayback, isRedTitle, type WaybackScan } from "./wayback";
import { RED_FLAG_PATTERNS } from "./red-flags";

/**
 * One domain's vetting: the checks of the skill's vet_domains.py, turned into
 * the team's BUY / BUY, with a note / AVOID verdict.
 *
 * AVOID (the script's automatic red flags, plus):
 *   - browsers flag it (Safe Browsing 2 or 3)
 *   - on a blacklist (Spamhaus DBL or SURBL)
 *   - 3+ archived drug / knock-off pages
 *   - 100+ archived Chinese / Japanese / Korean pages (a foreign spam takeover)
 *   - a yearly homepage title is gambling / adult / CJK
 *   - Majestic's last title is gambling / adult / CJK / Thai (from the browser step)
 *   - someone already owns it
 * BUY, with a note (anything a person must look at before buying):
 *   - archived URLs with keyword or CJK hits (the script's "needs a human look"), or 1–2 drug pages
 *   - Safe Browsing, registration, the blacklists, the archive URL list or the yearly titles couldn't be read
 *   - no archive history at all
 *   - no Majestic data, or Majestic data without a Trust Flow or without a last title
 *   - Majestic TF under 10, or flagged link texts
 * Reasons are fixed phrases (no page text), and never name Google.
 */

export type Verdict = "buy" | "buy_with_note" | "avoid";

/** What the browser step read in Majestic for one domain. */
export interface MajesticInput {
  domain: string;
  tf?: number;
  last_title?: string;
  anchors_flagged?: string[];
}

export interface VetEvidence {
  registration: RdapStatus;
  safe_browsing: SafeBrowsingResult;
  blacklists: DnsblResult;
  wayback: WaybackScan;
  majestic: Omit<MajesticInput, "domain"> | null;
}

export interface VetResult {
  domain: string;
  verdict: Verdict;
  reasons: string[];
  evidence: VetEvidence;
}

/** Majestic TF at or above this is the team's bar. */
export const TF_BAR = 10;
/** This many archived drug / knock-off pages is an automatic AVOID (as in the script). */
const DRUG_PAGES_AVOID = 3;
/**
 * This many archived Chinese / Japanese / Korean pages means the domain was
 * taken over by a foreign-language spam site (red-flags.md: roxyyarns had ~850,
 * tanggera 3,000+). Below it, CJK URLs stay a "read them" note.
 */
export const CJK_PAGES_AVOID = 100;

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function isRedMajesticTitle(title: string): boolean {
  const p = RED_FLAG_PATTERNS;
  return isRedTitle(title) || p.gamblingEn.test(title) || p.slotTerm.test(title) || p.adult.test(title) || p.thai.test(title);
}

function avoidReasons(e: VetEvidence): string[] {
  const out: string[] = [];
  if (e.registration === "registered") out.push("someone already owns it (not free to register)");
  if (e.safe_browsing.verdict === "unsafe") out.push("browsers flag it as a dangerous site");
  if (isBlacklisted(e.blacklists)) {
    const surbl = e.blacklists.surbl;
    const what = surbl !== null && surbl !== SURBL_UNKNOWN && surbl !== "listed" ? ` (${surbl})` : "";
    out.push(`on a spam blacklist${what}`);
  }
  if (e.wayback.counts.drug_or_knockoff >= DRUG_PAGES_AVOID) out.push("hosted drug / knock-off spam pages");
  if (e.wayback.counts.cjk >= CJK_PAGES_AVOID) {
    out.push(`hosted ${e.wayback.counts.cjk} Chinese / Japanese / Korean pages (looks like a spam takeover)`);
  }
  if (e.wayback.titles.some((t) => t.red_flag)) out.push("a homepage title looks like gambling / adult / Chinese spam");
  if (e.majestic?.last_title && isRedMajesticTitle(e.majestic.last_title)) {
    out.push("the last title Majestic saw looks like gambling / adult / Chinese spam");
  }
  return out;
}

/** Kinds of spam among the flagged link texts, in a fixed order. */
function anchorKinds(anchors: string[]): string[] {
  const p = RED_FLAG_PATTERNS;
  const gambling = anchors.some((a) => p.gamblingEn.test(a) || p.slotTerm.test(a) || p.gamblingZh.test(a));
  const knockoff = anchors.some((a) => p.knockoffBrand.test(a));
  return [...(gambling ? ["gambling"] : []), ...(knockoff ? ["knock-off goods"] : [])];
}

function hasMajesticData(m: VetEvidence["majestic"]): boolean {
  return m !== null && (m.tf !== undefined || m.last_title !== undefined || m.anchors_flagged !== undefined);
}

function noteReasons(e: VetEvidence): string[] {
  const out: string[] = [];
  const { counts } = e.wayback;
  if (e.registration === "unknown") out.push("couldn't confirm it's free to register; check before buying");
  if (e.safe_browsing.verdict === "unknown") out.push("its browser safety status couldn't be read; check it by hand");
  if (e.blacklists.spamhaus === null || e.blacklists.surbl === SURBL_UNKNOWN) {
    out.push("blacklists couldn't be checked; check by hand");
  }
  if (!e.wayback.available) out.push("the archive history couldn't be read; check it by hand");
  else if (e.wayback.urls === 0) out.push("no archive history");
  if (!e.wayback.titles_available || e.wayback.failed_snapshots > 0) {
    out.push("archive titles couldn't be read; check by hand");
  }
  if (counts.drug_or_knockoff > 0) {
    out.push(`${plural(counts.drug_or_knockoff, "archived URL looks", "archived URLs look")} like drug / knock-off spam; read ${counts.drug_or_knockoff === 1 ? "it" : "them"}`);
  }
  if (counts.keyword > 0) {
    out.push(
      counts.keyword === 1
        ? "1 archived URL has an adult / gambling / spam word; read it (often harmless)"
        : `${counts.keyword} archived URLs have adult / gambling / spam words; read them (often harmless)`,
    );
  }
  if (counts.cjk > 0) {
    out.push(`${plural(counts.cjk, "archived URL is a", "archived URLs are")} Chinese / Japanese / Korean ${counts.cjk === 1 ? "page" : "pages"}; read ${counts.cjk === 1 ? "it" : "them"}`);
  }
  if (!hasMajesticData(e.majestic)) {
    out.push("no backlink data; check Majestic by hand");
  } else {
    // Partial data: the TF bar and the last-title check (it caught takeovers Wayback missed) weren't run.
    if (e.majestic?.tf === undefined) out.push("no Trust Flow given; check Majestic by hand");
    if (e.majestic?.last_title === undefined) out.push("no last title given; check Majestic by hand");
  }
  const tf = e.majestic?.tf;
  if (tf !== undefined && tf < TF_BAR) out.push(`TF ${tf} is under ${TF_BAR}`);
  // Every supplied flagged link text counts; the patterns only name what kind of spam it is.
  const anchors = e.majestic?.anchors_flagged ?? [];
  if (anchors.length > 0) {
    const kinds = anchorKinds(anchors);
    out.push(
      `${plural(anchors.length, "spam link text points", "spam link texts point")} at it` +
        `${kinds.length > 0 ? ` (${kinds.join(", ")})` : ""}; disavow ${anchors.length === 1 ? "it" : "them"}`,
    );
  }
  return out;
}

/** The verdict and its short reasons for one domain's evidence. */
export function decideVerdict(e: VetEvidence): { verdict: Verdict; reasons: string[] } {
  const avoid = avoidReasons(e);
  if (avoid.length > 0) return { verdict: "avoid", reasons: avoid };
  const notes = noteReasons(e);
  if (notes.length > 0) return { verdict: "buy_with_note", reasons: notes };
  return { verdict: "buy", reasons: [`clean archive history (${plural(e.wayback.urls, "archived URL", "archived URLs")})`] };
}

/** Majestic data without the domain, keeping only the fields that were given. */
function majesticEvidence(m: MajesticInput | undefined): VetEvidence["majestic"] {
  if (!m) return null;
  return {
    ...(m.tf !== undefined ? { tf: m.tf } : {}),
    ...(m.last_title !== undefined ? { last_title: m.last_title } : {}),
    ...(m.anchors_flagged !== undefined ? { anchors_flagged: m.anchors_flagged } : {}),
  };
}

/** Run every check for one domain, in the script's order (slow: the Wayback part is paced). */
export async function vetDomain(domain: string, majestic?: MajesticInput): Promise<VetResult> {
  const registration = await checkRdap(domain);
  const safe_browsing = await checkSafeBrowsing(domain);
  const blacklists = await checkDnsbl(domain);
  const wayback = await scanWayback(domain);
  const evidence: VetEvidence = { registration, safe_browsing, blacklists, wayback, majestic: majesticEvidence(majestic) };
  return { domain, ...decideVerdict(evidence), evidence };
}
