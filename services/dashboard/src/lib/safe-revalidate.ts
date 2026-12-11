import { revalidatePath } from "next/cache";

/**
 * `revalidatePath` that never throws. Cores run both inside a request (server
 * actions, API routes) and detached from one (MCP background jobs). In a job
 * the call is usually a silent no-op after the response has ended, but Next
 * can throw "static generation store missing" when there is no request
 * store. A failed revalidation only means a page is served from cache a little
 * longer, so it is logged and ignored. Inside a request it behaves exactly like
 * `revalidatePath`.
 */
export function safeRevalidatePath(path: string, type?: "layout" | "page"): void {
  try {
    if (type === undefined) revalidatePath(path);
    else revalidatePath(path, type);
  } catch (err) {
    console.warn("[revalidate] skipped", path, err instanceof Error ? err.message : err);
  }
}
