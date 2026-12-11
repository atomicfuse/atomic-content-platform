// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("node:dns/promises", () => ({ resolve4: vi.fn() }));

import { resolve4 } from "node:dns/promises";
import { decideVerdict, vetDomain, type MajesticInput, type VetResult } from "../vet";
import { formatSlackText } from "../slack";
import { resetWaybackPacerForTests } from "../wayback";
import { DECEMBER, fixtureDns, fixtureFetch, type DomainFixture } from "./fixtures";

function use(fixtures: Record<string, DomainFixture>): void {
  vi.stubGlobal("fetch", fixtureFetch(fixtures));
  vi.mocked(resolve4).mockImplementation(fixtureDns(fixtures) as unknown as typeof resolve4);
}

/** Vet with Majestic data (TF 20 and a plain last title) unless told otherwise; `null` = none given. */
async function vet(
  domain: string,
  majestic: MajesticInput | null = { domain, tf: 20, last_title: "Home" },
): Promise<VetResult> {
  const p = vetDomain(domain, majestic ?? undefined);
  await vi.runAllTimersAsync();
  return p;
}

beforeEach(() => {
  vi.useFakeTimers();
  resetWaybackPacerForTests();
  use(DECEMBER);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("vetDomain: the December cases", () => {
  it("tanggera.com → avoid (gambling homepage titles)", async () => {
    const r = await vet("tanggera.com");
    expect(r.verdict).toBe("avoid");
    expect(r.reasons).toEqual(["a homepage title looks like gambling / adult / Chinese spam"]);
    expect(r.evidence.wayback.titles.filter((t) => t.red_flag).map((t) => t.year)).toEqual([2018, 2022]);
  });

  it("germinategardens.com → avoid (hacked pharmacy URLs, clean titles)", async () => {
    const r = await vet("germinategardens.com");
    expect(r.verdict).toBe("avoid");
    expect(r.reasons).toEqual(["hosted drug / knock-off spam pages"]);
    expect(r.evidence.wayback.counts.drug_or_knockoff).toBe(60);
    expect(r.evidence.wayback.titles.every((t) => !t.red_flag)).toBe(true);
  });

  it("philadelphiacityguide.com → avoid (Safe Browsing 3)", async () => {
    const r = await vet("philadelphiacityguide.com");
    expect(r.verdict).toBe("avoid");
    expect(r.evidence.safe_browsing).toEqual({ status: 3, verdict: "unsafe" });
    expect(r.reasons).toEqual(["browsers flag it as a dangerous site"]);
  });

  it("totemcontent.com → buy", async () => {
    const r = await vet("totemcontent.com");
    expect(r.verdict).toBe("buy");
    expect(r.evidence.registration).toBe("free");
    expect(r.evidence.blacklists).toEqual({ spamhaus: false, surbl: null });
    expect(r.reasons).toEqual(["clean archive history (5 archived URLs)"]);
  });

  it("justladycake.com → buy_with_note (one archived URL to look at)", async () => {
    const r = await vet("justladycake.com");
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["1 archived URL has an adult / gambling / spam word; read it (often harmless)"]);
    expect(r.evidence.wayback.flagged).toEqual([
      { url: "http://justladycake.com/gateaux/gateau-poker-anniversaire/", reason: "adult / gambling / spam word" },
    ]);
  });
});

describe("vetDomain: other rules", () => {
  const clean = DECEMBER["totemcontent.com"]!;

  it("a blacklist hit is avoid", async () => {
    use({ "listed.com": { ...clean, dns: { surbl: "127.0.0.64" } } });
    const r = await vet("listed.com");
    expect(r.verdict).toBe("avoid");
    expect(r.reasons).toEqual(["on a spam blacklist (abuse)"]);
  });

  it("a registered domain is avoid; an unreadable registration is a note", async () => {
    use({ "owned.com": { ...clean, rdap: 200 }, "maybe.com": { ...clean, rdap: 503 } });
    expect((await vet("owned.com")).verdict).toBe("avoid");
    const maybe = await vet("maybe.com");
    expect(maybe.verdict).toBe("buy_with_note");
    expect(maybe.reasons).toEqual(["couldn't confirm it's free to register; check before buying"]);
  });

  it("an unreadable safety status or archive is never a plain buy", async () => {
    use({ "captcha.com": { ...clean, sb: "<html>captcha</html>" }, "noarchive.com": { ...clean, urls: null } });
    const a = await vet("captcha.com");
    expect(a.verdict).toBe("buy_with_note");
    expect(a.reasons).toEqual(["its browser safety status couldn't be read; check it by hand"]);
    const b = await vet("noarchive.com");
    expect(b.verdict).toBe("buy_with_note");
    expect(b.reasons).toEqual(["the archive history couldn't be read; check it by hand"]);
  });

  it("Majestic's last title with CJK gambling words is avoid, even with a clean Wayback", async () => {
    use({ "loughowellodge.com": clean });
    const r = await vet("loughowellodge.com", { domain: "loughowellodge.com", tf: 15, last_title: "PA捕鱼 - 官方网站" });
    expect(r.verdict).toBe("avoid");
    expect(r.reasons).toEqual(["the last title Majestic saw looks like gambling / adult / Chinese spam"]);
    expect(r.evidence.majestic).toEqual({ tf: 15, last_title: "PA捕鱼 - 官方网站" });
  });

  it("low TF and flagged link texts are notes", async () => {
    use({ "smallsite.com": clean });
    const r = await vet("smallsite.com", { domain: "smallsite.com", tf: 8, last_title: "Small Site", anchors_flagged: ["cheap jordans", "casino en ligne"] });
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["TF 8 is under 10", "2 spam link texts point at it (gambling, knock-off goods); disavow them"]);
  });

  it("a supplied flagged link text counts even when no pattern names its kind", async () => {
    use({ "smallsite.com": clean });
    const r = await vet("smallsite.com", { domain: "smallsite.com", tf: 15, last_title: "Small Site", anchors_flagged: ["exam dumps free"] });
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["1 spam link text points at it; disavow it"]);
    const zh = await vet("smallsite.com", { domain: "smallsite.com", tf: 15, last_title: "Small Site", anchors_flagged: ["万博体育"] });
    expect(zh.reasons).toEqual(["1 spam link text points at it (gambling); disavow it"]);
  });

  it("a 'sexy' Majestic title is not adult spam (red-flags.md: usually fine)", async () => {
    use({ "mamashop.com": clean });
    const r = await vet("mamashop.com", { domain: "mamashop.com", tf: 12, last_title: "Sexy nursing bras | Mama Shop" });
    expect(r.verdict).toBe("buy");
  });

  it("partial Majestic data: a missing Trust Flow is a note, never a plain buy", async () => {
    const r = await vet("totemcontent.com", { domain: "totemcontent.com", last_title: "Totem Content" });
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["no Trust Flow given; check Majestic by hand"]);
  });

  it("partial Majestic data: a missing last title is a note, never a plain buy", async () => {
    const r = await vet("totemcontent.com", { domain: "totemcontent.com", tf: 25 });
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["no last title given; check Majestic by hand"]);
    const anchorsOnly = await vet("totemcontent.com", { domain: "totemcontent.com", anchors_flagged: [] });
    expect(anchorsOnly.verdict).toBe("buy_with_note");
    expect(anchorsOnly.reasons).toEqual([
      "no Trust Flow given; check Majestic by hand",
      "no last title given; check Majestic by hand",
    ]);
  });

  it("no Majestic data is a note", async () => {
    const r = await vet("totemcontent.com", null);
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["no backlink data; check Majestic by hand"]);
    const empty = await vet("totemcontent.com", { domain: "totemcontent.com" });
    expect(empty.reasons).toEqual(["no backlink data; check Majestic by hand"]);
  });

  it("no archive history at all is a note, never a clean buy", async () => {
    use({ "fresh.com": { ...clean, urls: [], snapshots: [] } });
    const r = await vet("fresh.com");
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["no archive history"]);
  });

  it("the URL list is fine but the snapshot list returns 503: buy_with_note", async () => {
    use({ "nostamps.com": { ...clean, timestampsDown: true } });
    const r = await vet("nostamps.com");
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["archive titles couldn't be read; check by hand"]);
  });

  it("a yearly snapshot that fails is a note", async () => {
    use({ "badsnap.com": { ...clean, snapshots: [{ ts: "20150101000000", html: "", status: 500 }] } });
    const r = await vet("badsnap.com");
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["archive titles couldn't be read; check by hand"]);
  });

  it("unknown blacklist answers are a note", async () => {
    use({ "refused.com": { ...clean, dns: { spamhaus: "127.255.255.254" } }, "blocked.com": { ...clean, dns: { surbl: "127.0.0.1" } } });
    for (const d of ["refused.com", "blocked.com"]) {
      const r = await vet(d);
      expect(r.verdict).toBe("buy_with_note");
      expect(r.reasons).toEqual(["blacklists couldn't be checked; check by hand"]);
    }
  });

  it("1–2 drug pages are a note, 3 or more are avoid", async () => {
    use({ "two.com": { ...clean, urls: ["http://two.com/buy-cialis-without-prescription/", "http://two.com/viagra-50mg"] } });
    const r = await vet("two.com");
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons).toEqual(["2 archived URLs look like drug / knock-off spam; read them"]);
  });
});

describe("decideVerdict: Chinese / Japanese / Korean takeovers", () => {
  function evidence(cjk: number): Parameters<typeof decideVerdict>[0] {
    return {
      registration: "free",
      safe_browsing: { status: 1, verdict: "clean" },
      blacklists: { spamhaus: false, surbl: null },
      wayback: {
        available: true,
        urls: 6000,
        flagged: [],
        counts: { drug_or_knockoff: 0, keyword: 0, cjk },
        titles: [],
        titles_available: true,
        failed_snapshots: 0,
      },
      majestic: { tf: 14, last_title: "A blog", anchors_flagged: [] },
    };
  }

  it("100 or more CJK pages is an AVOID, even when the titles couldn't be read", () => {
    const e = evidence(3334);
    e.wayback.titles_available = false;
    const r = decideVerdict(e);
    expect(r.verdict).toBe("avoid");
    expect(r.reasons).toEqual(["hosted 3334 Chinese / Japanese / Korean pages (looks like a spam takeover)"]);
  });

  it("a few CJK pages stay a note to read", () => {
    const r = decideVerdict(evidence(99));
    expect(r.verdict).toBe("buy_with_note");
    expect(r.reasons[0]).toContain("99 archived URLs are Chinese / Japanese / Korean pages");
  });
});

describe("formatSlackText", () => {
  function result(domain: string, verdict: VetResult["verdict"], reasons: string[], tf?: number): VetResult {
    return {
      domain,
      verdict,
      reasons,
      evidence: {
        registration: "free",
        safe_browsing: { status: verdict === "avoid" ? 3 : 1, verdict: verdict === "avoid" ? "unsafe" : "clean" },
        blacklists: { spamhaus: false, surbl: null },
        wayback: {
          available: true,
          urls: 5,
          flagged: [],
          counts: { drug_or_knockoff: 0, keyword: 0, cjk: 0 },
          titles: [],
          titles_available: true,
          failed_snapshots: 0,
        },
        majestic: tf === undefined ? null : { tf },
      },
    };
  }

  it("groups BUY / BUY, with a note / AVOID, one line per domain with its reasons", () => {
    const text = formatSlackText([
      result("tanggera.com", "avoid", ["a homepage title looks like gambling / adult / Chinese spam"]),
      result("totemcontent.com", "buy", ["clean archive history (5 archived URLs)"], 14),
      result("justladycake.com", "buy_with_note", ["1 archived URL has an adult / gambling / spam word; read it (often harmless)"]),
      result("philadelphiacityguide.com", "avoid", ["browsers flag it as a dangerous site"]),
    ]);
    expect(text).toBe(
      [
        "Domain check: 4 domains. BUY 1, BUY with a note 1, AVOID 2.",
        "",
        "BUY",
        "• totemcontent.com (TF 14): clean archive history (5 archived URLs)",
        "",
        "BUY, with a note",
        "• justladycake.com: 1 archived URL has an adult / gambling / spam word; read it (often harmless)",
        "",
        "AVOID",
        "• tanggera.com: a homepage title looks like gambling / adult / Chinese spam",
        "• philadelphiacityguide.com: browsers flag it as a dangerous site",
      ].join("\n"),
    );
  });

  it("leaves out empty groups and never says Google, OPTIONAL or publish days", () => {
    const text = formatSlackText([result("totemcontent.com", "buy", ["clean archive history (5 archived URLs)"])]);
    expect(text).not.toMatch(/BUY, with a note|AVOID/);
    expect(text).not.toMatch(/google|optional|publish|monday|tuesday|wednesday|thursday|friday/i);
  });
});
