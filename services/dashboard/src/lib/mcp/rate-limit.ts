const WINDOW_MS = 60_000;
const hits = new Map<string, number[]>();

/** Sliding one-minute window per person per tool, in memory. true = allowed. */
export function checkRate(email: string, tool: string, perMinute: number): boolean {
  const key = `${email}\u0000${tool}`;
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= perMinute) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  return true;
}

/** Test helper. */
export function resetRateLimitForTests(): void {
  hits.clear();
}
