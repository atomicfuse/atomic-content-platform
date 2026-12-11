import { NextResponse, type NextRequest } from "next/server";
import { importSimilarwebCsv, SimilarwebImportError, type SimilarwebImportResult } from "@/lib/similarweb/import";

/** Checklist results → latest Similarweb status per matched site. One bulk write (well under the gateway limit). */
export async function POST(request: NextRequest): Promise<NextResponse<SimilarwebImportResult | { error: string }>> {
  let csv = "";
  try {
    const body = (await request.json()) as { csv?: unknown };
    csv = typeof body.csv === "string" ? body.csv : "";
  } catch { /* empty body → handled below */ }

  try {
    return NextResponse.json(await importSimilarwebCsv(csv));
  } catch (err) {
    if (err instanceof SimilarwebImportError) return NextResponse.json({ error: err.message }, { status: 400 });
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
