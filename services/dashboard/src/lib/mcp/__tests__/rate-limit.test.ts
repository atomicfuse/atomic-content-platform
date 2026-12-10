import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { checkRate, resetRateLimitForTests } from "../rate-limit";

describe("checkRate", () => {
  beforeEach(() => {
    resetRateLimitForTests();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("allows perMinute calls then blocks", () => {
    expect(checkRate("a", "t", 2)).toBe(true);
    expect(checkRate("a", "t", 2)).toBe(true);
    expect(checkRate("a", "t", 2)).toBe(false);
  });

  it("is per person and per tool", () => {
    checkRate("a", "t", 1);
    expect(checkRate("b", "t", 1)).toBe(true);
    expect(checkRate("a", "u", 1)).toBe(true);
  });

  it("frees up after a minute", () => {
    checkRate("a", "t", 1);
    expect(checkRate("a", "t", 1)).toBe(false);
    vi.advanceTimersByTime(60_001);
    expect(checkRate("a", "t", 1)).toBe(true);
  });
});
