// @vitest-environment node
import { describe, it, expect } from "vitest";
import { filterJunk } from "../filter";

describe("filterJunk", () => {
  it("drops the December junk and keeps real old pages", () => {
    const { keep, dropped } = filterJunk([
      { url: "https://sunsetfare.com/quinoa-skillet/", ref_domains: 2 },
      { url: "https://sunsetfare.com/?s=pdfvce+exam+dumps", ref_domains: 3 },
      { url: "http://sunsetfare.com/recipe-index?utm_source=pinterest&utm_medium=social", ref_domains: 1 },
      { url: "http://www.wagnotes.com/nanobotrock/?nomobile=1", ref_domains: 1 },
      { url: "https://justladycake.com/pages/contact.html?COLLCC=1234567", ref_domains: 1 },
      { url: "https://justladycake.com/medias/images/img-6362.JPG", ref_domains: 4 },
      { url: "https://justladycake.com/logo.webp", ref_domains: 1 },
      { url: "https://sunsetfare.com/robots.txt", ref_domains: 2 },
      { url: "https://sunsetfare.com/wp-login.php", ref_domains: 1 },
      { url: "https://sunsetfare.com/feed/", ref_domains: 1 },
      { url: "https://sunsetfare.com/quinoa-skillet/feed/", ref_domains: 1 },
      { url: "https://sunsetfare.com/baked-rice-pilaf", ref_domains: 0 },
      { url: "https://totemcontent.com/download/caa-magazine-2017.pdf", ref_domains: 3 },
      { url: "https://www.fairesite.com/hobby_horse.html", ref_domains: 1 },
    ]);

    expect(keep.map((k) => k.path)).toEqual([
      "/quinoa-skillet/",
      "/download/caa-magazine-2017.pdf",
      "/hobby_horse.html",
    ]);
    expect(keep[0]).toEqual({
      url: "https://sunsetfare.com/quinoa-skillet/",
      ref_domains: 2,
      path: "/quinoa-skillet/",
      host: "sunsetfare.com",
    });
    expect(keep[2]!.host).toBe("fairesite.com");

    const reasons = Object.fromEntries(dropped.map((d) => [d.url, d.reason]));
    expect(reasons["https://sunsetfare.com/?s=pdfvce+exam+dumps"]).toBe("site search URL");
    expect(reasons["http://sunsetfare.com/recipe-index?utm_source=pinterest&utm_medium=social"]).toBe("tracking URL");
    expect(reasons["http://www.wagnotes.com/nanobotrock/?nomobile=1"]).toBe("tracking URL");
    expect(reasons["https://justladycake.com/pages/contact.html?COLLCC=1234567"]).toBe("tracking URL");
    expect(reasons["https://justladycake.com/medias/images/img-6362.JPG"]).toBe("image file");
    expect(reasons["https://justladycake.com/logo.webp"]).toBe("image file");
    expect(reasons["https://sunsetfare.com/robots.txt"]).toBe("robots.txt");
    expect(reasons["https://sunsetfare.com/wp-login.php"]).toBe("WordPress login");
    expect(reasons["https://sunsetfare.com/feed/"]).toBe("feed URL");
    expect(reasons["https://sunsetfare.com/quinoa-skillet/feed/"]).toBe("feed URL");
    expect(reasons["https://sunsetfare.com/baked-rice-pilaf"]).toBe("no referring domains");
    expect(dropped).toHaveLength(11);
  });

  it("drops any other query string, and text that isn't a URL", () => {
    const { keep, dropped } = filterJunk([
      { url: "https://sunsetfare.com/recipes?page=2", ref_domains: 1 },
      { url: "not a url at all", ref_domains: 1 },
    ]);
    expect(keep).toEqual([]);
    expect(dropped).toEqual([
      { url: "https://sunsetfare.com/recipes?page=2", reason: "query-string URL" },
      { url: "not a url at all", reason: "not a URL" },
    ]);
  });

  it("accepts bare paths and scheme-less URLs, merges repeats keeping the highest ref_domains", () => {
    const { keep, dropped } = filterJunk([
      { url: "/agency", ref_domains: 1 },
      { url: "totemcontent.com/news", ref_domains: 1 },
      { url: "http://www.totemcontent.com/news", ref_domains: 4 },
    ]);
    expect(dropped).toEqual([]);
    expect(keep).toEqual([
      { url: "/agency", ref_domains: 1, path: "/agency", host: null },
      { url: "totemcontent.com/news", ref_domains: 4, path: "/news", host: "totemcontent.com" },
    ]);
  });

  it("treats /x and /x/ as one page, keeping the higher ref_domains and the slash form", () => {
    const { keep } = filterJunk([
      { url: "https://justladycake.com/album/walle1.html", ref_domains: 1 },
      { url: "https://justladycake.com/album/walle1.html/", ref_domains: 3 },
      { url: "https://totemcontent.com/news/", ref_domains: 2 },
      { url: "https://totemcontent.com/news", ref_domains: 1 },
    ]);
    expect(keep).toEqual([
      { url: "https://justladycake.com/album/walle1.html", ref_domains: 3, path: "/album/walle1.html/", host: "justladycake.com" },
      { url: "https://totemcontent.com/news/", ref_domains: 2, path: "/news/", host: "totemcontent.com" },
    ]);
  });

  it("drops URLs over 500 characters", () => {
    const long = `https://x.com/${"a".repeat(500)}`;
    const { keep, dropped } = filterJunk([{ url: long, ref_domains: 1 }]);
    expect(keep).toEqual([]);
    expect(dropped).toEqual([{ url: long.slice(0, 100), reason: "URL too long" }]);
  });

  it("keeps rows with unknown referring domains (Wayback)", () => {
    const { keep } = filterJunk([{ url: "https://sunsetfare.com/quinoa-skillet", ref_domains: null }]);
    expect(keep).toHaveLength(1);
    expect(keep[0]!.ref_domains).toBeNull();
  });
});
