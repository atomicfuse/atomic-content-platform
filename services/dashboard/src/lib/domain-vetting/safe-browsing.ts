import { bodyText, httpGet, sleep } from "./http";

/**
 * Safe Browsing status from Google's public Transparency Report endpoint (the
 * one the skill's script reads). Only the domain name is sent.
 *   1 = clean, 2 = unsafe, 3 = some pages unsafe, 4 = check specific URLs,
 *   5 = unknown, 6 = no data (normal for small old sites).
 */
export type SafeBrowsingCode = 1 | 2 | 3 | 4 | 5 | 6;
export type SafeBrowsingVerdict = "clean" | "no_data" | "unsafe" | "unknown";

export interface SafeBrowsingResult {
  status: SafeBrowsingCode | null;
  verdict: SafeBrowsingVerdict;
}

const ENDPOINT = "https://transparencyreport.google.com/transparencyreport/api/v3/safebrowsing/status?site=";
const ATTEMPTS = 3;
/** Google sometimes serves a captcha page instead; wait 20 s, then 40 s (as the script does). */
export const SAFE_BROWSING_RETRY_MS = 20_000;

/** The status digit after `"sb.ssr",` in the response, or null. */
export function parseSafeBrowsing(body: string): SafeBrowsingCode | null {
  const m = body.match(/"sb\.ssr",(\d)/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 6 ? (n as SafeBrowsingCode) : null;
}

export function safeBrowsingVerdict(code: SafeBrowsingCode | null): SafeBrowsingVerdict {
  if (code === 1) return "clean";
  if (code === 6) return "no_data";
  if (code === 2 || code === 3) return "unsafe";
  return "unknown";
}

export async function checkSafeBrowsing(domain: string): Promise<SafeBrowsingResult> {
  const url = `${ENDPOINT}${encodeURIComponent(domain)}`;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const code = parseSafeBrowsing(bodyText(await httpGet(url, 30_000)));
    if (code !== null) return { status: code, verdict: safeBrowsingVerdict(code) };
    if (attempt < ATTEMPTS - 1) await sleep(SAFE_BROWSING_RETRY_MS * (attempt + 1));
  }
  return { status: null, verdict: "unknown" };
}
