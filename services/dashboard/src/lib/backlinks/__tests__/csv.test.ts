// @vitest-environment node
import { describe, it, expect } from "vitest";
import { targetUrl, toCloudflareCsv } from "../csv";

describe("toCloudflareCsv", () => {
  it("lists a path with and without the trailing slash, in the exact 7-column format", () => {
    expect(toCloudflareCsv([{ host: "comebackradio.com", from: "/home", to: "/" }])).toBe(
      "comebackradio.com/home,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE\n" +
        "comebackradio.com/home/,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE\n",
    );
  });

  it("lists a file name once (plus its slash form only when that was the recorded source)", () => {
    expect(
      toCloudflareCsv([{ host: "totemcontent.com", from: "/download/caa-magazine-2017.pdf", to: "/" }]),
    ).toBe("totemcontent.com/download/caa-magazine-2017.pdf,https://totemcontent.com/,301,FALSE,TRUE,FALSE,FALSE\n");
    expect(
      toCloudflareCsv([{ host: "justladycake.com", from: "/album/walle1.html/", to: "/cakes" }]).split("\n"),
    ).toEqual([
      "justladycake.com/album/walle1.html,https://justladycake.com/cakes,301,FALSE,TRUE,FALSE,FALSE",
      "justladycake.com/album/walle1.html/,https://justladycake.com/cakes,301,FALSE,TRUE,FALSE,FALSE",
      "",
    ]);
    for (const ext of ["htm", "php", "asp", "aspx", "HTML"]) {
      expect(toCloudflareCsv([{ host: "x.com", from: `/a.${ext}`, to: "/" }]).trim().split("\n")).toHaveLength(1);
    }
  });

  it("writes & in a target as %26", () => {
    expect(
      toCloudflareCsv([{ host: "sunsetfare.com", from: "/apple-pie-donuts/", to: "/category/desserts-&-baking" }]),
    ).toBe(
      "sunsetfare.com/apple-pie-donuts,https://sunsetfare.com/category/desserts-%26-baking,301,FALSE,TRUE,FALSE,FALSE\n" +
        "sunsetfare.com/apple-pie-donuts/,https://sunsetfare.com/category/desserts-%26-baking,301,FALSE,TRUE,FALSE,FALSE\n",
    );
  });

  it("drops a scheme but keeps www., skips repeated sources and returns '' for no rows", () => {
    const csv = toCloudflareCsv([
      { host: "https://Wagnotes.com/", from: "/nanobotrock", to: "/" },
      { host: "wagnotes.com", from: "/nanobotrock/", to: "/about" },
      { host: "www.wagnotes.com", from: "/old", to: "/" },
    ]);
    expect(csv.trim().split("\n")).toEqual([
      "wagnotes.com/nanobotrock,https://wagnotes.com/,301,FALSE,TRUE,FALSE,FALSE",
      "wagnotes.com/nanobotrock/,https://wagnotes.com/,301,FALSE,TRUE,FALSE,FALSE",
      "www.wagnotes.com/old,https://www.wagnotes.com/,301,FALSE,TRUE,FALSE,FALSE",
      "www.wagnotes.com/old/,https://www.wagnotes.com/,301,FALSE,TRUE,FALSE,FALSE",
    ]);
    expect(toCloudflareCsv([])).toBe("");
  });

  it("skips a source with a comma (those are added by hand), and encodes a comma in a target", () => {
    expect(toCloudflareCsv([{ host: "x.com", from: "/a,b.html", to: "/" }])).toBe("");
    const line = toCloudflareCsv([{ host: "x.com", from: "/a.html", to: "/c,d" }]).trim();
    expect(line).toBe("x.com/a.html,https://x.com/c%2Cd,301,FALSE,TRUE,FALSE,FALSE");
    expect(line.split(",")).toHaveLength(7);
  });

  it("percent-encodes each target path segment (a topic with ? or an apostrophe)", () => {
    expect(targetUrl("x.com", "/category/what's-new?")).toBe("https://x.com/category/what%27s-new%3F");
    expect(targetUrl("x.com", "/category/rock-#-roll")).toBe("https://x.com/category/rock-%23-roll");
    expect(targetUrl("x.com", "/category/desserts-&-baking")).toBe("https://x.com/category/desserts-%26-baking");
    expect(targetUrl("x.com", "/")).toBe("https://x.com/");
    const line = toCloudflareCsv([{ host: "x.com", from: "/old.pdf", to: "/category/kids' crafts & games?" }]).trim();
    expect(line).toBe("x.com/old.pdf,https://x.com/category/kids%27%20crafts%20%26%20games%3F,301,FALSE,TRUE,FALSE,FALSE");
  });
});
