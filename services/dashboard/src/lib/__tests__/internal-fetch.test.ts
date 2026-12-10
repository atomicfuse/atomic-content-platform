import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalFetchJson } from "../internal-fetch";

describe("internalFetchJson", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "http://dash.test");
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("uses AUTH_URL (the same public origin as the gate) when set", async () => {
    vi.stubEnv("AUTH_URL", "https://dash.example.com/");
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    await internalFetchJson("/api/site-stats", null);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      "https://dash.example.com/api/site-stats",
    );
  });

  it("falls back to localhost when no public URL is set", async () => {
    vi.stubEnv("NEXTAUTH_URL", "");
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    await internalFetchJson("/api/site-stats", null);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe("http://localhost:3001/api/site-stats");
  });

  it("forwards the cookie to the dashboard's own API", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ a: 1 }) });
    const out = await internalFetchJson("/api/site-stats", "a=b");
    expect(out).toEqual({ a: 1 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://dash.test/api/site-stats");
    expect(new Headers(init.headers).get("cookie")).toBe("a=b");
    expect(init.cache).toBe("no-store");
  });

  it("sends no cookie header for null", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    await internalFetchJson("/api/site-stats", null);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(init.headers).has("cookie")).toBe(false);
  });

  it("returns {} for a non-OK response", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ x: 1 }) });
    expect(await internalFetchJson("/api/x", "a=b")).toEqual({});
  });

  it("returns {} when fetch throws", async () => {
    fetchMock.mockRejectedValue(new Error("boom"));
    expect(await internalFetchJson("/api/x", "a=b")).toEqual({});
  });
});
