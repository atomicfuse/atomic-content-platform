import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("next/cache", () => cache);

import { safeRevalidatePath } from "../safe-revalidate";

describe("safeRevalidatePath", () => {
  beforeEach(() => cache.revalidatePath.mockReset());
  afterEach(() => vi.restoreAllMocks());

  it("calls revalidatePath with the path (and the type when given)", () => {
    safeRevalidatePath("/sites/wagnotes");
    safeRevalidatePath("/", "layout");
    expect(cache.revalidatePath).toHaveBeenNthCalledWith(1, "/sites/wagnotes");
    expect(cache.revalidatePath).toHaveBeenNthCalledWith(2, "/", "layout");
  });

  it("logs and swallows the error Next throws outside a request", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    cache.revalidatePath.mockImplementation(() => {
      throw new Error("Invariant: static generation store missing in revalidatePath /");
    });
    expect(() => safeRevalidatePath("/")).not.toThrow();
    expect(warn).toHaveBeenCalledWith("[revalidate] skipped", "/", expect.stringContaining("static generation store missing"));
  });
});
