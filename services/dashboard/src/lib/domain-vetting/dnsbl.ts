import { resolve4 } from "node:dns/promises";

/**
 * Spamhaus DBL and SURBL lookups.
 * - `spamhaus`: true = listed, false = not listed, null = unknown (query refused or failed).
 * - `surbl`: null = not listed; otherwise the listing's categories
 *   ("phishing", "malware", "abuse", "cracked", comma-joined), "listed" for a
 *   code without one of those bits, or "unknown" (query refused or failed).
 */
export interface DnsblResult {
  spamhaus: boolean | null;
  surbl: string | null;
}

export const SURBL_UNKNOWN = "unknown";

/** SURBL multi return codes are a bitmask on the last octet of 127.0.0.x. */
const SURBL_BITS: Array<[number, string]> = [
  [8, "phishing"],
  [16, "malware"],
  [64, "abuse"],
  [128, "cracked"],
];

type Answer = { kind: "listed"; ip: string } | { kind: "not_listed" } | { kind: "error" };

const NOT_LISTED_CODES = new Set(["ENOTFOUND", "ENODATA"]);

async function query(host: string): Promise<Answer> {
  try {
    const ips = await resolve4(host);
    const ip = ips[0];
    return ip ? { kind: "listed", ip } : { kind: "not_listed" };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" && NOT_LISTED_CODES.has(code) ? { kind: "not_listed" } : { kind: "error" };
  }
}

/** 127.255.255.x is the blocklists' "query refused" answer (e.g. from a public resolver). */
function refused(ip: string): boolean {
  return ip.startsWith("127.255.255.");
}

export function surblCategories(ip: string): string {
  // SURBL answers 127.0.0.1 when it blocks the querying resolver.
  if (refused(ip) || ip === "127.0.0.1") return SURBL_UNKNOWN;
  const last = Number(ip.split(".").pop());
  const names = SURBL_BITS.filter(([bit]) => (last & bit) !== 0).map(([, name]) => name);
  return names.length > 0 ? names.join(", ") : "listed";
}

export async function checkDnsbl(domain: string): Promise<DnsblResult> {
  const dbl = await query(`${domain}.dbl.spamhaus.org`);
  const sur = await query(`${domain}.multi.surbl.org`);

  let spamhaus: boolean | null = null;
  if (dbl.kind === "not_listed") spamhaus = false;
  else if (dbl.kind === "listed" && !refused(dbl.ip)) spamhaus = true;

  let surbl: string | null = SURBL_UNKNOWN;
  if (sur.kind === "not_listed") surbl = null;
  else if (sur.kind === "listed") surbl = surblCategories(sur.ip);

  return { spamhaus, surbl };
}

/** True when a blocklist actually lists the domain (unknown answers don't count). */
export function isBlacklisted(r: DnsblResult): boolean {
  return r.spamhaus === true || (r.surbl !== null && r.surbl !== SURBL_UNKNOWN);
}
