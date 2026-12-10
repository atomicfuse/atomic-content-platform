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
