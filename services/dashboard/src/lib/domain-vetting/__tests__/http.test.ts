// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { httpGet, MAX_REDIRECTS } from "../http";

const fetchMock = vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>();

function redirect(to: string, status = 302): Response {
  return new Response(null, { status, headers: { location: to } });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("httpGet", () => {
  it("truncates a body over the cap instead of failing", async () => {
    fetchMock.mockResolvedValue(new Response(new Uint8Array(5_000).fill(65), { status: 200 }));
    const r = await httpGet("https://web.archive.org/web/2014id_/http://a.com/", 1_000, 1_000);
    expect(r.status).toBe(200);
    expect(r.body.byteLength).toBe(1_000);
  });

  it("reads a streamed body in chunks and stops at the cap", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller): void {
        pulled += 1;
        controller.enqueue(new Uint8Array(400).fill(66));
        if (pulled > 100) controller.close();
      },
    });
    fetchMock.mockResolvedValue(new Response(stream, { status: 200 }));
    const r = await httpGet("https://web.archive.org/cdx/search/cdx?url=a.com/*", 1_000, 1_000);
    expect(r.body.byteLength).toBe(1_000);
    expect(pulled).toBeLessThan(10);
  });

  it("uses manual redirects and follows one that stays on the same host", async () => {
    fetchMock
      .mockResolvedValueOnce(redirect("/web/20140613000000id_/http://a.com/"))
      .mockResolvedValueOnce(new Response("<title>ok</title>", { status: 200 }));
    const r = await httpGet("https://web.archive.org/web/2014id_/http://a.com/", 1_000);
    expect(r.status).toBe(200);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([
      "https://web.archive.org/web/2014id_/http://a.com/",
      "https://web.archive.org/web/20140613000000id_/http://a.com/",
    ]);
    expect(fetchMock.mock.calls[0]![1]?.redirect).toBe("manual");
  });

  it("a 302 to another host is status 0", async () => {
    fetchMock.mockResolvedValueOnce(redirect("https://evil.example/steal"));
    const r = await httpGet("https://rdap.verisign.com/com/v1/domain/a.com", 1_000);
    expect(r).toEqual({ status: 0, body: new Uint8Array(), contentType: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a redirect to another allowed host, or to http, is status 0 too", async () => {
    fetchMock.mockResolvedValueOnce(redirect("https://web.archive.org/x"));
    expect((await httpGet("https://transparencyreport.google.com/x", 1_000)).status).toBe(0);
    fetchMock.mockResolvedValueOnce(redirect("http://web.archive.org/x"));
    expect((await httpGet("https://web.archive.org/y", 1_000)).status).toBe(0);
  });

  it(`gives up after ${MAX_REDIRECTS} redirects`, async () => {
    fetchMock.mockImplementation(async () => redirect("/again"));
    expect((await httpGet("https://web.archive.org/start", 1_000)).status).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
  });

  it("never requests a host outside the allow-list", async () => {
    expect((await httpGet("https://example.com/", 1_000)).status).toBe(0);
    expect((await httpGet("http://web.archive.org/", 1_000)).status).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
