import { getDashboardIndex } from "@/lib/db/dashboard-index";
import type { DashboardSiteEntry } from "@/types/dashboard";
import { UserError } from "./define-tool";

/** "https://www.WagNotes.com/x?y" -> "wagnotes.com"; "WagNotes" -> "wagnotes". */
export function normalizeSiteInput(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "");
}

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * A domain as a person types it ("https://www.WagNotes.com/about", "wagnotes.com:443")
 * as a bare hostname: trimmed, lower-cased, without scheme, `www.`, path or port.
 * The one domain check of create_site, launch_site and attach_domain; else a UserError.
 */
export function normalizeDomainInput(input: string): string {
  const domain = normalizeSiteInput(input);
  if (!HOSTNAME.test(domain)) throw new UserError(`"${input.trim()}" isn't a domain name; give one like wagnotes.com.`);
  return domain;
}

/** Find a site by slug or custom domain. Live sites only (soft-deleted ones are not in `sites`). */
export async function findSite(input: string): Promise<DashboardSiteEntry> {
  const key = normalizeSiteInput(input);
  const index = await getDashboardIndex();
  const norm = (d: string | null): string => (d ? normalizeSiteInput(d) : "");
  const hit =
    key === ""
      ? undefined
      : (index.sites.find((s) => s.domain.toLowerCase() === key) ??
        index.sites.find((s) => norm(s.custom_domain) === key));
  if (!hit) throw new UserError(`No site called ${input.trim()}`);
  return hit;
}

/**
 * Resolve a slug (`wagnotes`) or domain (`wagnotes.com`, `https://www.wagnotes.com/`)
 * to the dashboard-index `domain` (the site folder name). Unknown -> UserError "No site called <x>".
 */
export async function resolveSiteId(input: string): Promise<string> {
  return (await findSite(input)).domain;
}
