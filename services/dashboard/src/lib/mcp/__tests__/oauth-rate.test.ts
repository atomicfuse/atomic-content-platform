import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkRegisterRate,
  clientIp,
  registerTrackedIpsForTests,
  resetRegisterRateForTests,
} from "../oauth";

function headers(xff?: string): { get(name: string): string | null } {
  return { get: (name: string): string | null => (name === "x-forwarded-for" ? xff ?? null : null) };
}

describe("clientIp", () => {
  it("uses the rightmost x-forwarded-for entry (the hop our proxy appended)", () => {
    expect(clientIp(headers("1.2.3.4, 203.0.113.7"))).toBe("203.0.113.7");
    expect(clientIp(headers("spoofed, also-spoofed ,  198.51.100.1  "))).toBe("198.51.100.1");
  });

  it("uses a single entry as is", () => {
    expect(clientIp(headers("203.0.113.7"))).toBe("203.0.113.7");
  });

  it("is 'unknown' without the header or with an empty last entry", () => {
    expect(clientIp(headers())).toBe("unknown");
    expect(clientIp(headers(""))).toBe("unknown");
    expect(clientIp(headers("1.2.3.4, "))).toBe("unknown");
  });

  it("a client rotating the leftmost entry can't dodge the limit", () => {
    resetRegisterRateForTests();
    for (let i = 0; i < 20; i++) {
      expect(checkRegisterRate(clientIp(headers(`10.0.0.${i}, 203.0.113.7`)))).toBe(true);
    }
    expect(checkRegisterRate(clientIp(headers("10.9.9.9, 203.0.113.7")))).toBe(false);
  });
});

describe("checkRegisterRate memory cap", () => {
  beforeEach(() => {
    resetRegisterRateForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tracks at most 10 000 IPs, evicting the oldest", () => {
    for (let i = 0; i < 10_000; i++) checkRegisterRate(`ip-${i}`);
    expect(registerTrackedIpsForTests()).toBe(10_000);
    // Fill ip-0 up to its limit so we can tell whether it was evicted.
    for (let i = 0; i < 19; i++) checkRegisterRate("ip-0");
    expect(checkRegisterRate("ip-0")).toBe(false);
    checkRegisterRate("new-a"); // evicts the least recently seen: ip-1
    checkRegisterRate("new-b"); // evicts ip-2
    expect(registerTrackedIpsForTests()).toBe(10_000);
    // ip-0 was touched recently, so it is still tracked and still limited.
    expect(checkRegisterRate("ip-0")).toBe(false);
    // ip-1 was evicted, so it starts over.
    expect(checkRegisterRate("ip-1")).toBe(true);
    expect(registerTrackedIpsForTests()).toBe(10_000);
  });

  it("drops expired entries before evicting live ones", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
    for (let i = 0; i < 10_000; i++) checkRegisterRate(`ip-${i}`);
    vi.setSystemTime(new Date("2026-12-10T01:00:01Z")); // all older than the hour window
    checkRegisterRate("fresh");
    expect(registerTrackedIpsForTests()).toBe(1);
  });
});
