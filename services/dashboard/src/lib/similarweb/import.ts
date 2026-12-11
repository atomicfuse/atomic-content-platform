import { getDashboardIndex } from "@/lib/db/dashboard-index";
import { upsertSimilarwebStatuses } from "./store";
import { parseSimilarwebCsv } from "./parse";
import { matchSimilarwebRows } from "./match";

export interface SimilarwebImportResult {
  updated: number;
  ignored: number;
  rejected: Array<{ line: number; reason: string }>;
  unknown: string[];
}

/** A problem with the CSV itself (nothing was written). Anything else thrown is a server failure. */
export class SimilarwebImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimilarwebImportError";
  }
}

/** Rejection reasons shown when nothing could be imported. */
const REASONS_SHOWN = 3;

function everyRowRejected(rejected: SimilarwebImportResult["rejected"]): string {
  const shown = rejected.slice(0, REASONS_SHOWN).map((r) => r.reason).join("; ");
  const more = rejected.length > REASONS_SHOWN ? ` (and ${rejected.length - REASONS_SHOWN} more)` : "";
  return `Every row was rejected (${rejected.length}); nothing was imported. ${shown}${more}`;
}

/** Checklist results → latest Similarweb status per matched site. One bulk write. Shared by the route and the MCP tool. */
export async function importSimilarwebCsv(csv: string): Promise<SimilarwebImportResult> {
  const parsed = parseSimilarwebCsv(csv);
  if (parsed.missingColumns.length > 0) {
    throw new SimilarwebImportError(`This doesn't look like the checklist results — missing column: ${parsed.missingColumns.join(", ")}`);
  }
  const index = await getDashboardIndex();
  const { statuses, unknown } = matchSimilarwebRows(parsed.rows, index.sites, new Date().toISOString());
  if (statuses.length === 0) {
    throw new SimilarwebImportError(
      parsed.rows.length === 0 && parsed.rejected.length > 0
        ? everyRowRejected(parsed.rejected)
        : "No rows matched a site — nothing was imported",
    );
  }
  await upsertSimilarwebStatuses(statuses);
  return { updated: statuses.length, ignored: parsed.ignored, rejected: parsed.rejected, unknown };
}
