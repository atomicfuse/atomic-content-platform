import { publicBaseUrl } from "./public-url";

/**
 * Server-side fetch of the dashboard's own `/api/*` routes. Forwards the
 * visitor's session cookie so the call passes the login gate. Returns `{}` on
 * any failure so a page never breaks because one card could not load.
 */
export async function internalFetchJson(
  path: string,
  cookie: string | null,
): Promise<Record<string, unknown>> {
  const base = publicBaseUrl() || "http://localhost:3001";
  try {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    const resp = await fetch(`${base}${path}`, {
      cache: "no-store",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) return {};
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}
