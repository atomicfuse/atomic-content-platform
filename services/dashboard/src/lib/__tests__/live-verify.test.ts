// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  containsGaId,
  findPixelLoaderIslandUrl,
  GA_STAGING_NOTE,
  LIVE_BODY_MAX_BYTES,
  LIVE_FETCH_TIMEOUT_MS,
  readCappedText,
  verifyLiveSite,
  type ModernVerifyInput,
} from "@/lib/live-verify";

/**
 * The homepage HTML as Astro 6 renders `<PixelLoader server:defer />` with no
 * props (astro/dist/runtime/server/render/server-islands.js): a preload link in
 * <head> plus a module script that fetches the same GET URL.
 */
const ISLAND_PATH = "/_server-islands/PixelLoader?e=enc123&p=&s=";
const HOMEPAGE = `<!doctype html><html><head>
<link rel="preload" as="fetch" href="${ISLAND_PATH}" crossorigin="anonymous">
</head><body>
<!--[if astro]>server-island-start<![endif]--><script type="module" data-astro-rerun data-island-id="abc">const headers = new Headers({});
let response = await fetch('${ISLAND_PATH}', { headers });replaceServerIsland('abc', response);</script>
</body></html>`;

const ISLAND_WITH_GA = `<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC123XYZ"></script>
<script>gtag('config', 'G-ABC123XYZ');</script>`;

type Route = { status: number; body?: string; finalUrl?: string };

function stubFetch(routes: Record<string, Route>): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: string | URL): Promise<Response> => {
    const url = String(input);
    const r = routes[url];
    if (!r) return new Response("not found", { status: 404 });
    const res = new Response(r.body ?? "", { status: r.status, headers: { "content-type": "text/html" } });
    // A followed redirect shows up as the final URL on the response.
    if (r.finalUrl) Object.defineProperty(res, "url", { value: r.finalUrl });
    return res;
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const BASE_INPUT: ModernVerifyInput = {
  template: "modern",
  customDomain: "wagnotes.com",
  articleSlug: "best-dog-beds",
  topic: "Dog Health",
  ga4: "G-ABC123XYZ",
};

const ALL_OK: Record<string, Route> = {
  "https://wagnotes.com/": { status: 200, body: HOMEPAGE },
  "https://wagnotes.com/best-dog-beds": { status: 200 },
  "https://wagnotes.com/category/dog-health": { status: 200 },
  [`https://wagnotes.com${ISLAND_PATH}`]: { status: 200, body: ISLAND_WITH_GA },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("findPixelLoaderIslandUrl", () => {
  it("reads the island URL from the module script", () => {
    expect(findPixelLoaderIslandUrl(HOMEPAGE)).toBe(ISLAND_PATH);
  });

  it("falls back to the preload link and decodes &amp;", () => {
    const html = `<link rel="preload" as="fetch" href="/_server-islands/PixelLoader?e=x&amp;p=&amp;s=" crossorigin="anonymous">`;
    expect(findPixelLoaderIslandUrl(html)).toBe("/_server-islands/PixelLoader?e=x&p=&s=");
  });

  it("returns null when the page has no PixelLoader island", () => {
    expect(findPixelLoaderIslandUrl("<html><body>hi</body></html>")).toBeNull();
  });
});

/** A body that starts with `head` and then never ends; records whether the reader cancelled it. */
function endlessBody(head: string): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean; sent: () => number } {
  const enc = new TextEncoder();
  const chunk = enc.encode("x".repeat(64 * 1024));
  let first = true;
  let cancelled = false;
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller): void {
      const bytes = first ? enc.encode(head) : chunk;
      first = false;
      sent += bytes.byteLength;
      controller.enqueue(bytes);
    },
    cancel(): void {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled, sent: () => sent };
}

describe("readCappedText", () => {
  it("reads a short body whole", async () => {
    expect(await readCappedText(new Response("hello"))).toEqual({ text: "hello", truncated: false });
  });

  it("stops at the cap and cancels the stream", async () => {
    const body = endlessBody("start:");
    const r = await readCappedText(new Response(body.stream), 200_000);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBe(200_000);
    expect(r.text.startsWith("start:")).toBe(true);
    expect(body.cancelled()).toBe(true);
    expect(body.sent()).toBeLessThan(200_000 + 2 * 64 * 1024);
  });

  it("the live cap is 2 MB", () => {
    expect(LIVE_BODY_MAX_BYTES).toBe(2 * 1024 * 1024);
  });
});

describe("containsGaId", () => {
  it("matches the whole id only", () => {
    expect(containsGaId("gtag('config', 'G-ABC123');", "G-ABC123")).toBe(true);
    expect(containsGaId("gtag/js?id=G-ABC123&l=x", "G-ABC123")).toBe(true);
    expect(containsGaId("gtag('config', 'G-ABC1234');", "G-ABC123")).toBe(false);
    expect(containsGaId("gtag('config', 'XG-ABC123');", "G-ABC123")).toBe(false);
  });
});

describe("verifyLiveSite", () => {
  it("all four checks ok -> all_ok, using the island URL parsed from the homepage", async () => {
    const fetchMock = stubFetch(ALL_OK);
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.all_ok).toBe(true);
    expect(r.checks).toEqual([
      { name: "homepage", url: "https://wagnotes.com/", ok: true, status: 200 },
      { name: "article", url: "https://wagnotes.com/best-dog-beds", ok: true, status: 200 },
      { name: "category", url: "https://wagnotes.com/category/dog-health", ok: true, status: 200 },
      { name: "ga", url: `https://wagnotes.com${ISLAND_PATH}`, ok: true, status: 200 },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(`https://wagnotes.com${ISLAND_PATH}`, expect.anything());
  });

  it("reports www. and en. separately, without counting them in all_ok", async () => {
    stubFetch({
      ...ALL_OK,
      "https://www.wagnotes.com/": { status: 200, finalUrl: "https://www.wagnotes.com/" },
      // en. is missing: the stub answers 404.
    });
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.all_ok).toBe(true);
    expect(r.hostnames).toEqual([
      { name: "www", url: "https://www.wagnotes.com/", ok: true, status: 200 },
      { name: "en", url: "https://en.wagnotes.com/", ok: false, status: 404 },
    ]);
  });

  it("the island without the site's G- id -> GA not ok", async () => {
    stubFetch({
      ...ALL_OK,
      [`https://wagnotes.com${ISLAND_PATH}`]: { status: 200, body: "<script>gtag('config', 'G-OTHER999');</script>" },
    });
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.all_ok).toBe(false);
    const ga = r.checks.find((c) => c.name === "ga");
    expect(ga).toMatchObject({ ok: false, status: 200 });
    expect(ga?.note).toContain("G-ABC123XYZ");
    expect(ga?.note).toContain(GA_STAGING_NOTE);
  });

  it("G-ABC123 is not found in an island carrying G-ABC1234", async () => {
    stubFetch({
      ...ALL_OK,
      [`https://wagnotes.com${ISLAND_PATH}`]: {
        status: 200,
        body: `<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC1234"></script><script>gtag('config', 'G-ABC1234');</script>`,
      },
    });
    const r = await verifyLiveSite({ ...BASE_INPUT, ga4: "G-ABC123" });
    expect(r.checks.find((c) => c.name === "ga")?.ok).toBe(false);
  });

  it("a page that redirects to another host is not ok, 'redirected off-site'", async () => {
    stubFetch({
      ...ALL_OK,
      "https://wagnotes.com/best-dog-beds": { status: 200, finalUrl: "https://parked.example/landing" },
    });
    const r = await verifyLiveSite(BASE_INPUT);
    const article = r.checks.find((c) => c.name === "article");
    expect(article).toMatchObject({ ok: false, status: 200 });
    expect(article?.note).toContain("redirected off-site");
    expect(r.all_ok).toBe(false);
  });

  it("a redirect to www on the same domain stays ok", async () => {
    stubFetch({
      ...ALL_OK,
      "https://wagnotes.com/best-dog-beds": { status: 200, finalUrl: "https://www.wagnotes.com/best-dog-beds" },
    });
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.checks.find((c) => c.name === "article")?.ok).toBe(true);
  });

  it("a homepage redirected off-site fails the homepage and GA checks", async () => {
    stubFetch({
      ...ALL_OK,
      "https://wagnotes.com/": { status: 200, body: HOMEPAGE, finalUrl: "https://parked.example/" },
    });
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.checks.find((c) => c.name === "homepage")?.note).toContain("redirected off-site");
    expect(r.checks.find((c) => c.name === "ga")?.ok).toBe(false);
  });

  it("a 404 article -> article not ok", async () => {
    const { ["https://wagnotes.com/best-dog-beds"]: _gone, ...rest } = ALL_OK;
    stubFetch(rest);
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.all_ok).toBe(false);
    expect(r.checks.find((c) => c.name === "article")).toMatchObject({ ok: false, status: 404 });
    expect(r.checks.filter((c) => c.ok).map((c) => c.name)).toEqual(["homepage", "category", "ga"]);
  });

  it("no GA4 id, no article and no topic are each a failed check with a note", async () => {
    stubFetch(ALL_OK);
    const r = await verifyLiveSite({ ...BASE_INPUT, ga4: null, articleSlug: null, topic: null });
    expect(r.all_ok).toBe(false);
    for (const name of ["article", "category", "ga"]) {
      const c = r.checks.find((x) => x.name === name);
      expect(c?.ok, name).toBe(false);
      expect(c?.note, name).toBeTruthy();
    }
  });

  it("a homepage without the island -> GA not ok, saying so", async () => {
    stubFetch({ ...ALL_OK, "https://wagnotes.com/": { status: 200, body: "<html></html>" } });
    const r = await verifyLiveSite(BASE_INPUT);
    const ga = r.checks.find((c) => c.name === "ga");
    expect(ga).toMatchObject({ ok: false, status: null });
    expect(ga?.note).toMatch(/PixelLoader/);
  });

  it("never follows an island URL to another host", async () => {
    const html = `<script type="module">let response = await fetch('https://evil.example/_server-islands/PixelLoader?e=1', { headers });</script>`;
    const fetchMock = stubFetch({ ...ALL_OK, "https://wagnotes.com/": { status: 200, body: html } });
    const r = await verifyLiveSite(BASE_INPUT);
    expect(r.checks.find((c) => c.name === "ga")?.ok).toBe(false);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).not.toContain("https://evil.example/_server-islands/PixelLoader?e=1");
  });

  it("a Grid site checks a story from its pool at /story/<site>/<slug> and its first topic at /topic/<slug>", async () => {
    const pool = JSON.stringify({
      items: [
        { site: "aggregator", slug: "ext-story-123", kind: "external", pills: [] },
        { site: "cooknest", slug: "easy-pasta", pills: ["food"] },
      ],
    });
    const fetchMock = stubFetch({
      "https://gridnews.com/": { status: 200, body: HOMEPAGE },
      "https://gridnews.com/api/pool": { status: 200, body: pool },
      "https://gridnews.com/story/cooknest/easy-pasta": { status: 200 },
      "https://gridnews.com/topic/food-and-drink": { status: 200 },
      [`https://gridnews.com${ISLAND_PATH}`]: { status: 200, body: ISLAND_WITH_GA },
    });
    const r = await verifyLiveSite({
      template: "grid",
      customDomain: "gridnews.com",
      ga4: "G-ABC123XYZ",
      topicSlug: "food-and-drink",
    });
    expect(r.all_ok).toBe(true);
    expect(r.checks.map((c) => c.url)).toEqual([
      "https://gridnews.com/",
      "https://gridnews.com/story/cooknest/easy-pasta",
      "https://gridnews.com/topic/food-and-drink",
      `https://gridnews.com${ISLAND_PATH}`,
    ]);
    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("/category/"))).toBe(false);
  });

  it("a Grid whose pool has only aggregator stories checks one at /story/aggregator/<slug>", async () => {
    const pool = { items: [{ kind: "external", site: "aggregator", slug: "big-news-6b1b" }] };
    stubFetch({
      "https://gridnews.com/": { status: 200, body: HOMEPAGE },
      "https://gridnews.com/api/pool": { status: 200, body: JSON.stringify(pool) },
      "https://gridnews.com/story/aggregator/big-news-6b1b": { status: 200 },
      "https://gridnews.com/topic/food": { status: 200 },
      [`https://gridnews.com${ISLAND_PATH}`]: { status: 200, body: ISLAND_WITH_GA },
    });
    const r = await verifyLiveSite({ template: "grid", customDomain: "gridnews.com", ga4: "G-ABC123XYZ", topicSlug: "food" });
    expect(r.checks.find((c) => c.name === "article")).toMatchObject({
      ok: true,
      url: "https://gridnews.com/story/aggregator/big-news-6b1b",
    });
    expect(r.all_ok).toBe(true);
  });

  it("a Grid site with no stories at all fails the article check", async () => {
    stubFetch({
      "https://gridnews.com/": { status: 200, body: HOMEPAGE },
      "https://gridnews.com/api/pool": { status: 200, body: JSON.stringify({ items: [] }) },
      "https://gridnews.com/topic/food": { status: 200 },
      [`https://gridnews.com${ISLAND_PATH}`]: { status: 200, body: ISLAND_WITH_GA },
    });
    const r = await verifyLiveSite({ template: "grid", customDomain: "gridnews.com", ga4: "G-ABC123XYZ", topicSlug: "food" });
    expect(r.checks.find((c) => c.name === "article")).toMatchObject({ ok: false, url: "https://gridnews.com/api/pool" });
    expect(r.checks.find((c) => c.name === "category")?.ok).toBe(true);
  });

  it("an endless homepage is read up to the cap, cancelled, and its island still found", async () => {
    const body = endlessBody(HOMEPAGE);
    const routes = { ...ALL_OK };
    const fn = vi.fn(async (input: string | URL): Promise<Response> => {
      const url = String(input);
      if (url === "https://wagnotes.com/") return new Response(body.stream, { status: 200 });
      const r = routes[url];
      return r ? new Response(r.body ?? "", { status: r.status }) : new Response("", { status: 404 });
    });
    vi.stubGlobal("fetch", fn);
    const r = await verifyLiveSite(BASE_INPUT);
    expect(body.cancelled()).toBe(true);
    expect(body.sent()).toBeLessThan(LIVE_BODY_MAX_BYTES + 2 * 64 * 1024);
    expect(r.all_ok).toBe(true);
  });

  it("a Grid pool over the cap that doesn't parse is 'response too large'", async () => {
    const body = endlessBody('{"items":[');
    stubFetch({
      "https://gridnews.com/": { status: 200, body: HOMEPAGE },
      "https://gridnews.com/topic/food": { status: 200 },
      [`https://gridnews.com${ISLAND_PATH}`]: { status: 200, body: ISLAND_WITH_GA },
    });
    const base = vi.mocked(fetch);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> =>
        String(input) === "https://gridnews.com/api/pool" ? new Response(body.stream, { status: 200 }) : base(input, init),
      ),
    );
    const r = await verifyLiveSite({ template: "grid", customDomain: "gridnews.com", ga4: "G-ABC123XYZ", topicSlug: "food" });
    expect(r.checks.find((c) => c.name === "article")).toMatchObject({ ok: false, note: "response too large" });
    expect(body.cancelled()).toBe(true);
  });

  it("gives up on a fetch after 10 s", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit): Promise<Response> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const pending = verifyLiveSite(BASE_INPUT);
    await vi.advanceTimersByTimeAsync(LIVE_FETCH_TIMEOUT_MS);
    const r = await pending;
    expect(LIVE_FETCH_TIMEOUT_MS).toBe(10_000);
    expect(r.all_ok).toBe(false);
    const home = r.checks.find((c) => c.name === "homepage");
    expect(home).toMatchObject({ ok: false, status: null });
    expect(home?.note).toMatch(/10 s/);
  });
});
