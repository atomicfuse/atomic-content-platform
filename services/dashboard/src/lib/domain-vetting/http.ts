/**
 * Plain GETs for the vetting checks (port of `http_get` in the skill's
 * vet_domains.py). Never throws: a network error, timeout, refused redirect or
 * host outside the allow-list is status 0.
 */

/** The same User-Agent the skill's script sends. Carries nothing about the person. */
export const VETTING_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) domain-vetting-skill";

/** The only hosts the checks talk to. A redirect may only stay on the host it started on. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "rdap.verisign.com",
  "transparencyreport.google.com",
  "web.archive.org",
]);
export const MAX_REDIRECTS = 3;
/** Bodies are cut at this size unless the caller sets another cap. */
export const DEFAULT_MAX_BYTES = 1024 * 1024;

export interface HttpResult {
  /** HTTP status, or 0 when the request failed (network error, timeout, refused redirect). */
  status: number;
  /** At most the caller's byte cap: a longer body is truncated, not an error. */
  body: Uint8Array;
  contentType: string | null;
}

const FAILED: HttpResult = { status: 0, body: new Uint8Array(), contentType: null };

/** Read at most `max` bytes, then stop the download. */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < max) {
    const { done, value } = await reader.read();
    if (done) break;
    const take = Math.min(value.byteLength, max - total);
    chunks.push(take === value.byteLength ? value : value.subarray(0, take));
    total += take;
  }
  void reader.cancel().catch(() => undefined);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** The fetch to use (tests and the backlinks job pass their own). */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function httpGet(
  url: string,
  timeoutMs: number,
  maxBytes: number = DEFAULT_MAX_BYTES,
  fetchImpl: FetchLike = (u, init) => fetch(u, init),
): Promise<HttpResult> {
  try {
    let current = new URL(url);
    const host = current.hostname;
    if (current.protocol !== "https:" || !ALLOWED_HOSTS.has(host)) return FAILED;
    const signal = AbortSignal.timeout(timeoutMs);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await fetchImpl(current.href, {
        method: "GET",
        headers: { "User-Agent": VETTING_USER_AGENT },
        redirect: "manual",
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        void res.body?.cancel().catch(() => undefined);
        const location = res.headers.get("location");
        if (!location) return FAILED;
        const next = new URL(location, current);
        if (next.protocol !== "https:" || next.hostname !== host) return FAILED;
        current = next;
        continue;
      }
      return { status: res.status, body: await readCapped(res, maxBytes), contentType: res.headers.get("content-type") };
    }
    return FAILED;
  } catch {
    return FAILED;
  }
}

export function bodyText(r: HttpResult): string {
  return new TextDecoder("utf-8").decode(r.body);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
