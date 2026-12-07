/**
 * Dedup key for a source URL: host (no `www.`) + path, lowercased, no trailing
 * slash. The query string is dropped because it is almost always tracking
 * noise — except where it IS the identity of the page. YouTube watch URLs
 * (`youtube.com/watch?v=<id>`) all share the same path, so without the video
 * id every video collapsed to one key and all but the first were skipped as
 * duplicates (2026-12-07: whole wine/cocktail topics produced 0 articles).
 */
const YOUTUBE_HOSTS = new Set(["youtube.com", "m.youtube.com", "music.youtube.com"]);

export function sourceUrlKey(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const pathname = u.pathname.replace(/\/+$/, "").toLowerCase();
    if (YOUTUBE_HOSTS.has(host) && pathname === "/watch") {
      const videoId = u.searchParams.get("v");
      // Video ids are case-sensitive — keep the id exactly as given.
      if (videoId) return `youtube.com/watch?v=${videoId}`;
    }
    return `${host}${pathname}`;
  } catch {
    return url.replace(/\/+$/, "").toLowerCase();
  }
}
