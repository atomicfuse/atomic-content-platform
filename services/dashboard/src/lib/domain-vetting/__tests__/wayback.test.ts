// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  scanUrls,
  scanWayback,
  extractTitle,
  isRedTitle,
  resetWaybackPacerForTests,
  MAX_SNAPSHOTS,
  WAYBACK_PACE_MS,
} from "../wayback";
import { RED_FLAG_PATTERNS } from "../red-flags";
import { DECEMBER, fixtureFetch, type DomainFixture } from "./fixtures";

const enc = new TextEncoder();

beforeEach(() => {
  vi.useFakeTimers();
  resetWaybackPacerForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("scanUrls", () => {
  it("sorts hits into drug / knock-off pages, keyword hits and CJK pages", () => {
    const { flagged, counts } = scanUrls([
      "http://a.com/buy-synthroid-without-prescription/",
      "http://a.com/cheap-jordans-sale/",
      "http://a.com/viagra-100mg",
      "http://a.com/free-casino-games/",
      "http://a.com/wp-login.php",
      "http://a.com/%E6%96%B0%E9%97%BB/",
      "http://a.com/about/",
    ]);
    expect(counts).toEqual({ drug_or_knockoff: 3, keyword: 1, cjk: 1 });
    expect(flagged).toContainEqual({ url: "http://a.com/新闻/", reason: "Chinese / Japanese / Korean page" });
    expect(flagged).toContainEqual({ url: "http://a.com/free-casino-games/", reason: "adult / gambling / spam word" });
    expect(flagged).toContainEqual({ url: "http://a.com/cheap-jordans-sale/", reason: "drug / knock-off page" });
  });

  it("ignores long random tokens (parking params) and harmless words", () => {
    const { counts } = scanUrls(DECEMBER["totemcontent.com"]!.urls!);
    expect(counts).toEqual({ drug_or_knockoff: 0, keyword: 0, cjk: 0 });
  });

  it("keeps all counts but at most 15 / 15 / 10 example URLs", () => {
    const urls = Array.from({ length: 40 }, (_, i) => `http://a.com/casino-${i}/`);
    const { flagged, counts } = scanUrls(urls);
    expect(counts.keyword).toBe(40);
    expect(flagged).toHaveLength(15);
  });

  it("cuts each kept example URL at 300 characters (counts are unchanged)", () => {
    const long = `http://a.com/casino/${"ab/".repeat(700)}`;
    const { flagged, counts } = scanUrls([long]);
    expect(counts.keyword).toBe(1);
    expect(flagged[0]!.url).toHaveLength(300);
    expect(long.startsWith(flagged[0]!.url)).toBe(true);
  });

  it("decodes broken percent-escapes leniently", () => {
    expect(() => scanUrls(["http://a.com/%E6%96/%zz/poker"])).not.toThrow();
  });
});

describe("titles", () => {
  it("extracts and unescapes the title, or says (no title)", () => {
    expect(extractTitle(enc.encode("<html><TITLE lang=en>\n Tom &amp; Jerry&#39;s &#x4E2D; </TITLE>"), null)).toBe("Tom & Jerry's 中");
    expect(extractTitle(enc.encode("<html><body>none</body>"), null)).toBe("(no title)");
    expect(extractTitle(enc.encode(`<title>${"x".repeat(200)}</title>`), null)).toHaveLength(110);
  });

  it("decodes a GBK page by its meta charset, so Chinese titles are seen", () => {
    // "<title>中国</title>" in GBK.
    const body = Uint8Array.from([
      ...enc.encode('<meta http-equiv="Content-Type" content="text/html; charset=gbk"><title>'),
      0xd6, 0xd0, 0xb9, 0xfa,
      ...enc.encode("</title>"),
    ]);
    expect(extractTitle(body, null)).toBe("中国");
  });

  it("flags gambling, adult and CJK titles (the Python TITLE_RED + CJK rule)", () => {
    expect(isRedTitle("万博体育官方网站 - ManBetX")).toBe(true);
    expect(isRedTitle("Slot Gacor Hari Ini")).toBe(true);
    expect(isRedTitle("JILI slots online")).toBe(true);
    expect(isRedTitle("Best Online Casino")).toBe(true);
    expect(isRedTitle("Tanggera | A Filipino Blog")).toBe(false);
    expect(isRedTitle("Alphabet soup recipes")).toBe(false);
  });

  it("exports the red-flag patterns from the skill", () => {
    expect(RED_FLAG_PATTERNS.pharmaSlug.test("/buy-synthroid-without-prescription/")).toBe(true);
    expect(RED_FLAG_PATTERNS.knockoffBrand.test("cheap jordans")).toBe(true);
    expect(RED_FLAG_PATTERNS.gamblingZh.test("PA捕鱼 - 官方网站")).toBe(true);
    expect(RED_FLAG_PATTERNS.gamblingEn.test("casino en ligne")).toBe(true);
    expect(RED_FLAG_PATTERNS.slotTerm.test("Macan288 slot gacor")).toBe(true);
    expect(RED_FLAG_PATTERNS.adult.test("free porn")).toBe(true);
    expect(RED_FLAG_PATTERNS.adult.test("Sexy nursing bras")).toBe(false);
  });
});

describe("scanWayback", () => {
  it("waits 5 s before every Wayback request, including the first snapshot", async () => {
    const fx: Record<string, DomainFixture> = { "tanggera.com": DECEMBER["tanggera.com"]! };
    const fetchMock = fixtureFetch(fx);
    vi.stubGlobal("fetch", fetchMock);
    const calls = (): string[] => fetchMock.mock.calls.map(([u]) => String(u));
    const snapshotCalls = (): number => calls().filter((u) => u.includes("id_/")).length;

    const p = scanWayback("tanggera.com");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toEqual([
      "https://web.archive.org/cdx/search/cdx?url=tanggera.com/*&fl=original&collapse=urlkey&limit=20000",
    ]);

    // The snapshot list 5 s after the URL list...
    await vi.advanceTimersByTimeAsync(WAYBACK_PACE_MS);
    expect(calls()).toHaveLength(2);
    expect(calls()[1]).toContain("fl=timestamp");
    expect(snapshotCalls()).toBe(0);
    // ...and the first snapshot 5 s after that, then one every 5 s.
    await vi.advanceTimersByTimeAsync(WAYBACK_PACE_MS - 1);
    expect(snapshotCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshotCalls()).toBe(1);
    await vi.advanceTimersByTimeAsync(WAYBACK_PACE_MS);
    expect(snapshotCalls()).toBe(2);
    await vi.runAllTimersAsync();
    expect(snapshotCalls()).toBe(3);

    const scan = await p;
    expect(scan.available).toBe(true);
    expect(scan.titles_available).toBe(true);
    expect(scan.failed_snapshots).toBe(0);
    expect(scan.urls).toBe(3);
    expect(scan.titles).toEqual([
      { year: 2014, title: "Tanggera | A Filipino Blog", red_flag: false },
      { year: 2018, title: "万博体育官方网站 - ManBetX", red_flag: true },
      { year: 2022, title: "万博(中国)官方网站", red_flag: true },
    ]);
  });

  it("shares one pacer across concurrent scans", async () => {
    const fetchMock = fixtureFetch(DECEMBER);
    vi.stubGlobal("fetch", fetchMock);
    const times: number[] = [];
    fetchMock.mockImplementation(async (input: string | URL): Promise<Response> => {
      times.push(Date.now());
      return fixtureFetch(DECEMBER)(input);
    });
    const a = scanWayback("tanggera.com");
    const b = scanWayback("totemcontent.com");
    await vi.runAllTimersAsync();
    await Promise.all([a, b]);
    // 2 + 3 snapshots for tanggera, 2 + 2 for totemcontent: 9 requests, all at least 5 s apart.
    expect(times).toHaveLength(9);
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(WAYBACK_PACE_MS);
  });

  it(`reads only the last ${MAX_SNAPSHOTS} yearly snapshots`, async () => {
    const snapshots = Array.from({ length: 35 }, (_, i) => ({
      ts: `${1990 + i}0101000000`,
      html: "<title>Old shop</title>",
    }));
    const fetchMock = fixtureFetch({ "old.com": { rdap: 404, sb: 6, urls: ["http://old.com/"], snapshots } });
    vi.stubGlobal("fetch", fetchMock);
    const p = scanWayback("old.com");
    await vi.runAllTimersAsync();
    const scan = await p;
    expect(scan.titles).toHaveLength(MAX_SNAPSHOTS);
    expect(scan.titles[0]!.year).toBe(1995);
    expect(scan.titles.at(-1)!.year).toBe(2024);
  });

  it("a failed snapshot query or snapshot is counted, not read as a clean title", async () => {
    const clean = DECEMBER["totemcontent.com"]!;
    vi.stubGlobal(
      "fetch",
      fixtureFetch({
        "nostamps.com": { ...clean, timestampsDown: true },
        "badsnap.com": { ...clean, snapshots: [{ ts: "20150101000000", html: "", status: 503 }, clean.snapshots[1]!] },
      }),
    );
    const p1 = scanWayback("nostamps.com");
    await vi.runAllTimersAsync();
    const s1 = await p1;
    expect(s1.available).toBe(true);
    expect(s1.titles_available).toBe(false);
    expect(s1.titles).toEqual([]);

    const p2 = scanWayback("badsnap.com");
    await vi.runAllTimersAsync();
    const s2 = await p2;
    expect(s2.titles_available).toBe(true);
    expect(s2.failed_snapshots).toBe(1);
    expect(s2.titles.map((t) => t.year)).toEqual([2019]);
  });

  it("a Wayback outage is reported as not available after 4 tries", async () => {
    const fetchMock = fixtureFetch({ "down.com": { rdap: 404, sb: 6, urls: null, snapshots: [] } });
    vi.stubGlobal("fetch", fetchMock);
    const p = scanWayback("down.com");
    await vi.runAllTimersAsync();
    const scan = await p;
    expect(scan.available).toBe(false);
    expect(scan.urls).toBe(0);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("fl=original"))).toHaveLength(4);
  });
});
