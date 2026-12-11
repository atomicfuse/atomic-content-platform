import { z } from "zod";
import { importSimilarwebCsv, SimilarwebImportError } from "@/lib/similarweb/import";
import { defineTool, UserError, type ToolRegistrar } from "../define-tool";

const MAX_CSV_BYTES = 1024 * 1024;

const importSimilarweb = defineTool({
  name: "import_similarweb",
  description:
    "Import a Similarweb export (CSV) into the dashboard's Similarweb column. Columns: domain or site, similarweb (yes/no/unchecked), and optional global_rank and monthly_visits.",
  minRole: "editor",
  perMinute: 10,
  input: {
    csv: z
      .string()
      .max(MAX_CSV_BYTES, "The CSV is over 1 MB; split it and import in parts")
      .describe("The CSV text, header row first (at most 1 MB)"),
  },
  async run({ csv }) {
    if (Buffer.byteLength(csv, "utf8") > MAX_CSV_BYTES) throw new UserError("The CSV is over 1 MB; split it and import in parts");
    try {
      return await importSimilarwebCsv(csv);
    } catch (err) {
      if (err instanceof SimilarwebImportError) throw new UserError(err.message);
      throw err;
    }
  },
});

export const SIMILARWEB_TOOLS: readonly ToolRegistrar[] = [importSimilarweb];
