import { NextRequest, NextResponse } from "next/server";
import { saveSiteConfigCore, type SaveSiteInput } from "@/lib/site-config-save";

/**
 * Route Handler for saving staging edits.
 * Uses a plain HTTP response instead of RSC flight protocol,
 * avoiding the "Maximum array nesting exceeded" error that occurs
 * when Next.js bundles the full page RSC tree into server action responses.
 *
 * The save itself lives in `saveSiteConfigCore` (lib/site-config-save.ts);
 * this handler parses the body and maps the result to a response.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  let body: SaveSiteInput;
  try {
    body = (await req.json()) as SaveSiteInput;
  } catch {
    return NextResponse.json(
      { status: "error", message: "Invalid JSON body" },
      { status: 400 }
    );
  }

  const result = await saveSiteConfigCore(body);
  if (result.status === "ok") {
    return NextResponse.json({ status: "ok", ...(result.authors ? { authors: result.authors } : {}) });
  }
  const { httpStatus, ...errorBody } = result;
  return NextResponse.json(errorBody, { status: httpStatus });
}
