// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetWaybackPacerForTests, WAYBACK_PACE_MS } from "@/lib/domain-vetting/wayback";
import {
  buildSiteRedirects,
  checkStatus,
  combineSiteResults,
  waybackUrls,
  WAYBACK_NOTE,
  type SiteBacklinkResult,
} from "../build";

beforeEach(() => {
  resetWaybackPacerForTests();
});
afterEach(() => {
  vi.useRealTimers();
});

type FetchMock = ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

/** A fetch that answers from a url -> status table (404 when absent) and records calls. */
function fakeFetch(statuses: Record<string, number>, defaultStatus = 404): FetchMock {
  return vi.fn(async (url: string): Promise<Response> => new Response(null, { status: statuses[url] ?? defaultStatus }));
}

const site = {
  host: "sunsetfare.com",
  articles: [
    { slug: "easy-birria-tacos-recipe", title: "Easy Birria Tacos Recipe", topics: ["World Cuisine"] },
    { slug: "one-pan-quinoa-dinner", title: "One-Pan Quinoa Dinner", topics: ["Healthy Eating"] },
  ],
  topics: ["World Cuisine", "Desserts & Baking"],
};

describe("checkStatus", () => {
  it("uses HEAD with manual redirects and a timeout", async () => {
    const f = fakeFetch({ "https://x.com/a": 301 });
    expect(await checkStatus("https://x.com/a", f)).toEqual({ status: 301 });
    expect(f).toHaveBeenCalledTimes(1);
    const init = f.mock.calls[0]![1]!;
    expect(init.method).toBe("HEAD");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("falls back to GET when HEAD is refused (405/501) or throws", async () => {
    const f = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> =>
      new Response(null, { status: init?.method === "HEAD" ? 405 : 200 }),
    );
    expect(await checkStatus("https://x.com/a", f)).toEqual({ status: 200 });
    expect(f.mock.calls.map((c) => c[1]!.method)).toEqual(["HEAD", "GET"]);

    const g = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === "HEAD") throw new TypeError("fetch failed");
      return new Response(null, { status: 404 });
    });
    expect(await checkStatus("https://x.com/a", g)).toEqual({ status: 404 });
  });

  it("reports a timeout or an unreachable host as an error", async () => {
    const timeout = vi.fn(async (): Promise<Response> => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await checkStatus("https://x.com/a", timeout)).toEqual({ error: "timed out" });
    expect(timeout).toHaveBeenCalledTimes(1);

    const down = vi.fn(async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    });
    expect(await checkStatus("https://x.com/a", down)).toEqual({ error: "unreachable" });
  });
});

describe("buildSiteRedirects", () => {
  it("redirects only 404 sources, leaves real pages alone, and drops targets that aren't 200", async () => {
    const f = fakeFetch({
      "https://sunsetfare.com/": 200,
      "https://sunsetfare.com/easy-birria-tacos-recipe": 200,
      "https://sunsetfare.com/about": 200, // a real page on the new site
      "https://sunsetfare.com/old-moved": 301,
      "https://sunsetfare.com/gone": 410,
      "https://sunsetfare.com/category/desserts-%26-baking": 404, // target not live
    });
    const res = await buildSiteRedirects(
      site,
      [
        { url: "https://sunsetfare.com/recipes/birria-tacos/", ref_domains: 5 },
        { url: "https://sunsetfare.com/agency", ref_domains: 2 },
        { url: "https://sunsetfare.com/about", ref_domains: 3 },
        { url: "https://sunsetfare.com/old-moved", ref_domains: 1 },
        { url: "https://sunsetfare.com/gone", ref_domains: 1 },
        { url: "https://sunsetfare.com/desserts-baking", ref_domains: 1 },
        { url: "https://sunsetfare.com/?s=spam", ref_domains: 9 },
        { url: "https://elsewhere.com/x", ref_domains: 1 },
      ],
      { fetch: f },
    );

    expect(res.review).toEqual([
      { host: "sunsetfare.com", from: "/recipes/birria-tacos/", to: "/easy-birria-tacos-recipe", match: "article", score: 0.75, ref_domains: 5 },
      { host: "sunsetfare.com", from: "/agency", to: "/", match: "home", score: 0, ref_domains: 2 },
    ]);
    expect(res.left_alone).toEqual([
      { host: "sunsetfare.com", url: "https://sunsetfare.com/about", reason: "real page on the new site (200)" },
      { host: "sunsetfare.com", url: "https://sunsetfare.com/old-moved", reason: "already redirects on the new site (301)" },
    ]);
    expect(res.dropped_summary).toEqual({
      "site search URL": { count: 1, examples: ["https://sunsetfare.com/?s=spam"] },
      "not on sunsetfare.com": { count: 1, examples: ["https://elsewhere.com/x"] },
    });
    expect(res.left_as_404).toEqual([
      { host: "sunsetfare.com", url: "https://sunsetfare.com/gone", reason: "source returned 410, not 404" },
      {
        host: "sunsetfare.com",
        url: "https://sunsetfare.com/desserts-baking",
        reason: "target /category/desserts-&-baking returned 404, not 200",
      },
    ]);
    // Each distinct target is checked once, at the exact URL the CSV points to, and GET decides.
    const targetCalls = f.mock.calls.filter((c) => c[0] === "https://sunsetfare.com/");
    expect(targetCalls.map((c) => c[1]!.method)).toEqual(["HEAD", "GET"]);
  });

  it("confirms with GET before trusting a HEAD 404 (source) or a HEAD non-200 (target)", async () => {
    // A server that answers every HEAD with 404 but GET correctly.
    const f = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === "HEAD") return new Response(null, { status: 404 });
      const ok = url === "https://sunsetfare.com/" || url === "https://sunsetfare.com/real-page";
      return new Response(null, { status: ok ? 200 : 404 });
    });
    const res = await buildSiteRedirects(
      site,
      [
        { url: "https://sunsetfare.com/real-page", ref_domains: 1 },
        { url: "https://sunsetfare.com/agency", ref_domains: 1 },
      ],
      { fetch: f },
    );
    expect(res.left_alone).toEqual([
      { host: "sunsetfare.com", url: "https://sunsetfare.com/real-page", reason: "real page on the new site (200)" },
    ]);
    expect(res.review).toEqual([expect.objectContaining({ from: "/agency", to: "/" })]);
    expect(res.left_as_404).toEqual([]);
  });

  it("confirms a target's HEAD 200 with GET and drops it when GET disagrees", async () => {
    const f = vi.fn(async (_url: string, init?: RequestInit): Promise<Response> =>
      new Response(null, { status: init?.method === "HEAD" ? 200 : 404 }),
    );
    // Sources: HEAD 200 -> left alone, so use a source whose HEAD is 404 instead.
    const g = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === "https://sunsetfare.com/agency") return new Response(null, { status: 404 });
      return f(url, init);
    });
    const res = await buildSiteRedirects(site, [{ url: "https://sunsetfare.com/agency", ref_domains: 1 }], { fetch: g });
    expect(res.review).toEqual([]);
    expect(res.left_as_404).toEqual([
      { host: "sunsetfare.com", url: "https://sunsetfare.com/agency", reason: "target / returned 404, not 200" },
    ]);
  });

  it("leaves a comma path for a person to add by hand, without checking it", async () => {
    const f = fakeFetch({ "https://sunsetfare.com/": 200 });
    const res = await buildSiteRedirects(
      site,
      [
        { url: "https://sunsetfare.com/a,b", ref_domains: 1 },
        { url: "https://sunsetfare.com/c%2Cd", ref_domains: 1 },
      ],
      { fetch: f },
    );
    expect(res.review).toEqual([]);
    expect(res.left_as_404.map((r) => r.reason)).toEqual(["comma in path, add by hand", "comma in path, add by hand"]);
    expect(f).not.toHaveBeenCalled();
  });

  it("uses a www. custom domain exactly as stored, and still accepts apex backlink URLs", async () => {
    const f = fakeFetch({ "https://www.sunsetfare.com/": 200 });
    const res = await buildSiteRedirects(
      { ...site, host: "www.sunsetfare.com" },
      [
        { url: "https://sunsetfare.com/agency", ref_domains: 1 },
        { url: "https://elsewhere.com/x", ref_domains: 1 },
      ],
      { fetch: f },
    );
    expect(res.host).toBe("www.sunsetfare.com");
    expect(res.review).toEqual([expect.objectContaining({ host: "www.sunsetfare.com", from: "/agency", to: "/" })]);
    expect(f.mock.calls.map((c) => c[0])).toContain("https://www.sunsetfare.com/agency");
    expect(Object.keys(res.dropped_summary)).toEqual(["not on sunsetfare.com"]);
    expect(combineSiteResults([res]).csv).toContain("www.sunsetfare.com/agency,https://www.sunsetfare.com/,");
  });

  it("stops after 10 timeouts in a row and never redirects the unchecked sources", async () => {
    const f = vi.fn(async (): Promise<Response> => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const urls = Array.from({ length: 40 }, (_, i) => ({ url: `https://sunsetfare.com/old-${i}`, ref_domains: 1 }));
    const res = await buildSiteRedirects(site, urls, { fetch: f });
    expect(f.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(f.mock.calls.length).toBeLessThan(14);
    expect(res.review).toEqual([]);
    expect(res.unchecked.length).toBe(40 - f.mock.calls.length);
    expect(res.unchecked).not.toContain("https://sunsetfare.com/old-0");
    expect(res.notes).toContainEqual(expect.stringContaining("after 10 timeouts in a row"));
  });

  it("stops after the time budget and lists what it didn't check", async () => {
    let clock = 0;
    const f = vi.fn(async (url: string): Promise<Response> => {
      clock += 60_000; // each source check takes a minute
      return new Response(null, { status: url === "https://sunsetfare.com/" ? 200 : 404 });
    });
    const urls = Array.from({ length: 30 }, (_, i) => ({ url: `https://sunsetfare.com/old-${i}`, ref_domains: 1 }));
    const res = await buildSiteRedirects(site, urls, { fetch: f, now: () => clock });
    expect(res.unchecked.length).toBeGreaterThan(0);
    expect(res.review.length + res.unchecked.length).toBe(30);
    for (const row of res.review) expect(res.unchecked).not.toContain(`https://sunsetfare.com${row.from}`);
    expect(res.notes).toContainEqual(expect.stringContaining("after 15 minutes"));
  });

  it("keeps a 5000-URL Wayback result under 300 KB, with full review rows and capped lists", async () => {
    const cdx: string[][] = [["original"]];
    for (let i = 0; i < 5000; i++) {
      const kind = i % 5;
      const slug = `old-recipe-page-number-${i}-with-a-fairly-long-descriptive-slug-for-testing`;
      if (kind === 0) cdx.push([`https://sunsetfare.com/wp-content/uploads/${slug}.jpg`]);
      else if (kind === 1) cdx.push([`https://sunsetfare.com/${slug}?utm_source=x`]);
      else if (kind === 2) cdx.push([`https://other-domain.com/${slug}`]);
      else cdx.push([`https://sunsetfare.com/${slug}`]);
    }
    const f = vi.fn(async (url: string): Promise<Response> => {
      if (url.startsWith("https://web.archive.org/")) return Response.json(cdx);
      // A quarter of the 500 checked sources (125) are real pages, so left_alone overflows its cap.
      const n = Number(/number-(\d+)-/.exec(url)?.[1] ?? -1);
      if (url === "https://sunsetfare.com/" || n % 10 === 3) return new Response(null, { status: 200 });
      return new Response(null, { status: 404 });
    });
    const res = await buildSiteRedirects(site, undefined, { fetch: f });
    const out = combineSiteResults([res]);
    const bytes = Buffer.byteLength(JSON.stringify(out), "utf8");
    expect(bytes).toBeLessThan(300 * 1024);
    // The step output (what a resume reads back) is the same bounded shape.
    expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThan(300 * 1024);
    expect(res.left_alone).toHaveLength(100);
    expect(res.notes).toContainEqual(expect.stringMatching(/^left_alone: \+\d+ more not listed$/));
    expect(res.notes).toContainEqual("left_alone: +25 more not listed");
    expect(res.review).toHaveLength(375);
    expect(out.csv.trim().split("\n")).toHaveLength(750);
    expect(res.notes).toContainEqual("Only the first 500 of 2000 old URLs were checked.");
    expect(res.dropped_summary["image file"]).toEqual({ count: 1000, examples: expect.any(Array) });
    expect(res.dropped_summary["image file"]!.examples).toHaveLength(10);
    expect(res.dropped_summary["tracking URL"]!.count).toBe(1000);
    expect(res.dropped_summary["not on sunsetfare.com"]!.count).toBe(1000);
  });

  it("never redirects a path that is a published article, even if it doesn't answer 200", async () => {
    const f = fakeFetch({ "https://sunsetfare.com/": 200 });
    const res = await buildSiteRedirects(
      site,
      [{ url: "https://sunsetfare.com/one-pan-quinoa-dinner/", ref_domains: 1 }],
      { fetch: f },
    );
    expect(res.review).toEqual([]);
    expect(res.left_alone).toEqual([
      {
        host: "sunsetfare.com",
        url: "https://sunsetfare.com/one-pan-quinoa-dinner/",
        reason: "real page on the new site (article)",
      },
    ]);
    expect(f).not.toHaveBeenCalled();
  });

  it("checks at most 4 URLs at a time", async () => {
    let inFlight = 0;
    let peak = 0;
    const f = vi.fn(async (url: string): Promise<Response> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return new Response(null, { status: url === "https://sunsetfare.com/" ? 200 : 404 });
    });
    const urls = Array.from({ length: 12 }, (_, i) => ({ url: `https://sunsetfare.com/old-${i}`, ref_domains: 1 }));
    const res = await buildSiteRedirects(site, urls, { fetch: f });
    expect(res.review).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });

  it("with no old_urls, uses the Wayback list and marks every row as weaker", async () => {
    const cdx = [["original"], ["http://sunsetfare.com:80/agency"], ["https://www.sunsetfare.com/logo.png"]];
    const f = vi.fn(async (url: string): Promise<Response> => {
      if (url.startsWith("https://web.archive.org/cdx/search/cdx?")) return Response.json(cdx);
      return new Response(null, { status: url === "https://sunsetfare.com/" ? 200 : 404 });
    });
    const res = await buildSiteRedirects(site, undefined, { fetch: f });
    expect(res.source).toBe("wayback");
    expect(res.notes).toEqual([WAYBACK_NOTE]);
    expect(res.review).toEqual([
      { host: "sunsetfare.com", from: "/agency", to: "/", match: "home", score: 0, ref_domains: null, note: WAYBACK_NOTE },
    ]);
    expect(res.left_as_404).toEqual([]);
    expect(res.dropped_summary).toEqual({
      "image file": { count: 1, examples: ["https://www.sunsetfare.com/logo.png"] },
    });
    const cdxUrl = new URL(String(f.mock.calls[0]![0]));
    expect(cdxUrl.searchParams.get("url")).toBe("sunsetfare.com");
    expect(cdxUrl.searchParams.get("matchType")).toBe("domain");
  });

  it("notes a Wayback failure instead of failing the site", async () => {
    const f = vi.fn(async (): Promise<Response> => new Response("busy", { status: 503 }));
    const res = await buildSiteRedirects(site, undefined, { fetch: f });
    expect(res.review).toEqual([]);
    expect(res.notes).toEqual([
      "The Wayback Machine didn't answer (503), so no old URLs were checked for sunsetfare.com. Run it again later or pass old_urls.",
    ]);
  });
});

describe("waybackUrls", () => {
  it("goes through the vetting Wayback pacer: a second request waits until 5 s after the first finished", async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    const f = vi.fn(async (): Promise<Response> => {
      times.push(Date.now());
      return Response.json([["original"], ["http://x.com/a"]]);
    });
    const a = waybackUrls("x.com", f);
    const b = waybackUrls("y.com", f);
    await vi.runAllTimersAsync();
    await Promise.all([a, b]);
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(WAYBACK_PACE_MS);
  });

  it("reads the CDX answer through the capped reader (8 MB): a bigger answer is cut, not read whole", async () => {
    const MB = 1024 * 1024;
    let pulled = 0;
    const head = new TextEncoder().encode('[["original"],["http://x.com/');
    const tail = new TextEncoder().encode('"]]');
    const filler = new Uint8Array(MB).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller): void {
        pulled += 1;
        if (pulled === 1) controller.enqueue(head);
        else if (pulled <= 21) controller.enqueue(filler);
        else {
          controller.enqueue(tail);
          controller.close();
        }
      },
    });
    const f = vi.fn(async (): Promise<Response> => new Response(stream, { status: 200 }));
    await expect(waybackUrls("x.com", f)).rejects.toThrow("unreadable answer");
    expect(pulled).toBeLessThan(12);
  });

  it("returns archived URLs with unknown referring domains", async () => {
    const f = vi.fn(async (): Promise<Response> => Response.json([["original"], ["http://x.com/a"], ["http://x.com/b"]]));
    expect(await waybackUrls("x.com", f)).toEqual([
      { url: "http://x.com/a", ref_domains: null },
      { url: "http://x.com/b", ref_domains: null },
    ]);
  });
});

describe("combineSiteResults", () => {
  it("merges sites and builds the CSV from the kept rows only", () => {
    const out = combineSiteResults([
      {
        host: "comebackradio.com",
        source: "backlinks",
        review: [{ host: "comebackradio.com", from: "/home", to: "/", match: "home", score: 0, ref_domains: 3 }],
        left_alone: [{ host: "comebackradio.com", url: "https://comebackradio.com/about", reason: "real page on the new site (200)" }],
        left_as_404: [{ host: "comebackradio.com", url: "https://comebackradio.com/gone", reason: "source returned 410, not 404" }],
        dropped_summary: { "image file": { count: 1, examples: ["https://comebackradio.com/x.png"] } },
        unchecked: [],
        notes: [],
      },
      {
        host: "minorminor.com",
        source: "wayback",
        review: [],
        left_alone: [],
        left_as_404: [],
        dropped_summary: {},
        unchecked: ["https://minorminor.com/late"],
        notes: [WAYBACK_NOTE],
      },
    ] satisfies SiteBacklinkResult[]);
    expect(out.csv).toBe(
      "comebackradio.com/home,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE\n" +
        "comebackradio.com/home/,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE\n",
    );
    expect(out.review).toHaveLength(1);
    expect(out.left_alone).toHaveLength(1);
    expect(out.left_as_404).toHaveLength(1);
    expect(out.notes).toEqual([{ host: "minorminor.com", note: WAYBACK_NOTE }]);
    expect(out.dropped_summary).toEqual({
      "comebackradio.com": { "image file": { count: 1, examples: ["https://comebackradio.com/x.png"] } },
    });
    expect(out.unchecked).toEqual([{ host: "minorminor.com", url: "https://minorminor.com/late" }]);
  });
});
