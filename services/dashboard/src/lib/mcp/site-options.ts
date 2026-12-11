import { getVerticals } from "@/lib/reference-data";
import { listNetworkDirectory } from "@/lib/github";
import type { Weekday } from "@/lib/site-create";
import { UserError } from "./define-tool";

/**
 * The valid choices for a site's groups and vertical, shared by the MCP tools
 * that set them (`create_site`, `update_site`). Each check throws a `UserError`
 * that lists the valid values.
 */

/** Group ids: the `groups/<id>.yaml` files in the network repo, sorted. */
export async function readGroupIds(): Promise<string[]> {
  const entries = await listNetworkDirectory("groups");
  return entries
    .filter((e) => e.type === "file" && e.name.endsWith(".yaml"))
    .map((e) => e.name.replace(/\.yaml$/, ""))
    .sort();
}

/** Every group must exist; otherwise "Unknown group(s): … Valid groups: …". */
export async function checkGroupIds(groups: readonly string[]): Promise<void> {
  const valid = await readGroupIds();
  const unknown = groups.filter((g) => !valid.includes(g));
  if (unknown.length > 0) {
    throw new UserError(
      `Unknown group${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Valid groups: ${valid.join(", ") || "none"}`,
    );
  }
}

/** The Content Aggregator vertical with this name (case-insensitive), or "Unknown vertical …". */
export async function resolveVertical(name: string): Promise<{ id: string; name: string }> {
  const verticals = await getVerticals();
  const hit = verticals.find((v) => v.name.toLowerCase() === name.trim().toLowerCase());
  if (!hit) throw new UserError(`Unknown vertical "${name}". Valid verticals: ${verticals.map((v) => v.name).join(", ")}`);
  return { id: hit.id, name: hit.name };
}

/** Publishing days: 1–2 different weekdays (create_site, launch_site and update_site). */
export function checkPreferredDays(days: readonly Weekday[] | undefined): void {
  if (days === undefined) return;
  if (days.length < 1 || days.length > 2 || new Set(days).size !== days.length) {
    throw new UserError("preferred_days takes 1–2 different weekdays.");
  }
}
