// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("node:dns/promises", () => ({ resolve4: vi.fn() }));

import { resolve4 } from "node:dns/promises";
import { checkRdap } from "../rdap";
import { checkSafeBrowsing, parseSafeBrowsing } from "../safe-browsing";
import { checkDnsbl } from "../dnsbl";
import { nxdomain, sbBody } from "./fixtures";

const fetchMock = vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>();

function answerDns(answers: Record<string, string | Error>): void {
  vi.mocked(resolve4).mockImplementation((async (host: string): Promise<string[]> => {
    const a = answers[host];
    if (a === undefined) throw nxdomain(host);
    if (a instanceof Error) throw a;
    return [a];
  }) as unknown as typeof resolve4);
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(resolve4).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("checkRdap", () => {
  it("404 means nobody owns it: free", async () => {
    fetchMock.mockResolvedValue(new Response("", { status: 404 }));
    await expect(checkRdap("totemcontent.com")).resolves.toBe("free");
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://rdap.verisign.com/com/v1/domain/totemcontent.com");
  });

  it("200 means registered", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
    await expect(checkRdap("example.com")).resolves.toBe("registered");
  });

  it("any other status or a network error is unknown", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 503 }));
    await expect(checkRdap("example.com")).resolves.toBe("unknown");
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(checkRdap("example.com")).resolves.toBe("unknown");
  });

  it("a TLD without a Verisign RDAP endpoint, or a subdomain, is unknown, with no request", async () => {
    await expect(checkRdap("example.org")).resolves.toBe("unknown");
    await expect(checkRdap("blog.example.com")).resolves.toBe("unknown");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Safe Browsing", () => {
  it('parses "sb.ssr",3 as unsafe', () => {
    expect(parseSafeBrowsing(sbBody("philadelphiacityguide.com", 3))).toBe(3);
    expect(parseSafeBrowsing(')]}\'\n[["sb.ssr",1,false]]')).toBe(1);
    expect(parseSafeBrowsing("<html>captcha</html>")).toBeNull();
    expect(parseSafeBrowsing('[["sb.ssr",9]]')).toBeNull();
  });

  it("maps codes to verdicts: 2/3 unsafe, 1 clean, 6 no data, 4/5 unknown", async () => {
    const cases: Array<[number, string]> = [[1, "clean"], [2, "unsafe"], [3, "unsafe"], [4, "unknown"], [5, "unknown"], [6, "no_data"]];
    for (const [code, verdict] of cases) {
      fetchMock.mockResolvedValueOnce(new Response(sbBody("example.com", code)));
      await expect(checkSafeBrowsing("example.com")).resolves.toEqual({ status: code, verdict });
    }
  });

  it("sends nothing but the domain name to Google's public endpoint", async () => {
    fetchMock.mockResolvedValue(new Response(sbBody("totemcontent.com", 6)));
    await checkSafeBrowsing("totemcontent.com");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      "https://transparencyreport.google.com/transparencyreport/api/v3/safebrowsing/status?site=totemcontent.com",
    );
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("cookie")).toBe(false);
  });

  it("retries a captcha page after 20 s, then 40 s, then gives up as unknown", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => new Response("<html>unusual traffic</html>"));
    const p = checkSafeBrowsing("example.com");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(p).resolves.toEqual({ status: null, verdict: "unknown" });
  });

  it("a retry that gets through returns its status", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(new Response("<html>captcha</html>"))
      .mockResolvedValueOnce(new Response(sbBody("example.com", 1)));
    const p = checkSafeBrowsing("example.com");
    await vi.runAllTimersAsync();
    await expect(p).resolves.toEqual({ status: 1, verdict: "clean" });
  });
});

describe("checkDnsbl", () => {
  it("not listed anywhere: spamhaus false, surbl null", async () => {
    answerDns({});
    await expect(checkDnsbl("totemcontent.com")).resolves.toEqual({ spamhaus: false, surbl: null });
    expect(vi.mocked(resolve4).mock.calls.map((c) => c[0])).toEqual([
      "totemcontent.com.dbl.spamhaus.org",
      "totemcontent.com.multi.surbl.org",
    ]);
  });

  it("SURBL 127.0.0.64 is abuse", async () => {
    answerDns({ "bad.com.multi.surbl.org": "127.0.0.64" });
    await expect(checkDnsbl("bad.com")).resolves.toEqual({ spamhaus: false, surbl: "abuse" });
  });

  it("SURBL codes are a bitmask: 8 phishing, 16 malware, 64 abuse, 128 cracked", async () => {
    answerDns({ "bad.com.multi.surbl.org": "127.0.0.216" });
    await expect(checkDnsbl("bad.com")).resolves.toEqual({ spamhaus: false, surbl: "phishing, malware, abuse, cracked" });
    answerDns({ "bad.com.multi.surbl.org": "127.0.0.2" });
    await expect(checkDnsbl("bad.com")).resolves.toEqual({ spamhaus: false, surbl: "listed" });
  });

  it("a Spamhaus answer is listed", async () => {
    answerDns({ "bad.com.dbl.spamhaus.org": "127.0.1.2" });
    await expect(checkDnsbl("bad.com")).resolves.toEqual({ spamhaus: true, surbl: null });
  });

  it("a refused or failed query is unknown, not clean", async () => {
    answerDns({
      "x.com.dbl.spamhaus.org": "127.255.255.254",
      "x.com.multi.surbl.org": "127.0.0.1",
    });
    await expect(checkDnsbl("x.com")).resolves.toEqual({ spamhaus: null, surbl: "unknown" });
    const timeout = Object.assign(new Error("queryA ETIMEOUT"), { code: "ETIMEOUT" });
    answerDns({ "x.com.dbl.spamhaus.org": timeout, "x.com.multi.surbl.org": timeout });
    await expect(checkDnsbl("x.com")).resolves.toEqual({ spamhaus: null, surbl: "unknown" });
  });
});
