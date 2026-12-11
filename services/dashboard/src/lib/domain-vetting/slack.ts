import type { Verdict, VetResult } from "./vet";

/**
 * A plain-text block ready to paste into Slack: BUY / BUY, with a note / AVOID,
 * one line per domain with its short reasons. Empty groups are left out.
 * It never names Google (the skill's Slack rule).
 */

const GROUPS: Array<[Verdict, string]> = [
  ["buy", "BUY"],
  ["buy_with_note", "BUY, with a note"],
  ["avoid", "AVOID"],
];

function line(r: VetResult): string {
  const tf = r.evidence.majestic?.tf;
  const label = tf === undefined ? r.domain : `${r.domain} (TF ${tf})`;
  return `• ${label}: ${r.reasons.join("; ")}`;
}

export function formatSlackText(results: VetResult[]): string {
  const count = (v: Verdict): number => results.filter((r) => r.verdict === v).length;
  const groups = GROUPS.filter(([v]) => count(v) > 0);
  const tally = groups.map(([v, title]) => `${title.replace(",", "")} ${count(v)}`).join(", ");
  const header = `Domain check: ${results.length} ${results.length === 1 ? "domain" : "domains"}.${tally ? ` ${tally}.` : ""}`;
  const blocks = groups.map(([v, title]) => [title, ...results.filter((r) => r.verdict === v).map(line)].join("\n"));
  return [header, ...blocks].join("\n\n");
}
