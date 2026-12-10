import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeoutError, withTimeout } from "../with-timeout";

describe("withTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves with the work's value and clears its timer", async () => {
    vi.useFakeTimers();
    expect(await withTimeout(Promise.resolve(7), 1_500, "x")).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes the work's rejection through and clears its timer", async () => {
    vi.useFakeTimers();
    await expect(withTimeout(Promise.reject(new Error("down")), 1_500, "x")).rejects.toThrow("down");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with '<label> timed out after <ms> ms' when the timer wins", async () => {
    vi.useFakeTimers();
    const pending = withTimeout(new Promise<never>(() => {}), 1_500, "lookup");
    const assertion = expect(pending).rejects.toThrow("lookup timed out after 1500 ms");
    const typed = expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(1_500);
    await assertion;
    await typed;
    expect(vi.getTimerCount()).toBe(0);
  });
});
