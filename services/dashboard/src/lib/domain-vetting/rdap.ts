import { httpGet } from "./http";

export type RdapStatus = "free" | "registered" | "unknown";

/** Verisign's RDAP servers by TLD. Other TLDs aren't checked (the team buys .com). */
const RDAP_BASE: Record<string, string> = {
  com: "https://rdap.verisign.com/com/v1/domain/",
  net: "https://rdap.verisign.com/net/v1/domain/",
};

/** Is the domain free to register? RDAP 404 = nobody owns it, 200 = registered. */
export async function checkRdap(domain: string): Promise<RdapStatus> {
  const labels = domain.split(".");
  const base = RDAP_BASE[labels[labels.length - 1] ?? ""];
  // Only a registrable name (example.com): a subdomain would 404 and read as "free".
  if (!base || labels.length !== 2) return "unknown";
  const { status } = await httpGet(`${base}${domain}`, 30_000);
  if (status === 404) return "free";
  if (status === 200) return "registered";
  return "unknown";
}
