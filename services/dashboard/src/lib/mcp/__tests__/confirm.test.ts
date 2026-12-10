import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

import { createConfirm, useConfirm, stableJson } from "../confirm";
import { resetMcpIndexesForTests } from "../collections";

const E = "staff@atomiclabs.io";

describe("confirm tokens", () => {
  beforeEach(() => {
    fake.cols.clear();
    resetMcpIndexesForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("stable JSON sorts keys recursively", () => {
    expect(stableJson({ b: 1, a: { d: 1, c: 2 } })).toBe(stableJson({ a: { c: 2, d: 1 }, b: 1 }));
  });

  it("is single use and stores only a hash", async () => {
    const t = await createConfirm(E, "delete_article", { slug: "a" });
    expect(t).toMatch(/^atl_cf_/);
    expect(JSON.stringify(fake.cols.get("mcp_confirmations")!.docs)).not.toContain(t);
    expect(await useConfirm(t, E, "delete_article", { slug: "a" })).toBe(true);
    expect(await useConfirm(t, E, "delete_article", { slug: "a" })).toBe(false);
  });

  it("refuses another email, another tool and a changed input", async () => {
    const t = await createConfirm(E, "delete_article", { slug: "a", site: "s" });
    expect(await useConfirm(t, "friend@gmail.com", "delete_article", { slug: "a", site: "s" })).toBe(false);
    expect(await useConfirm(t, E, "other_tool", { slug: "a", site: "s" })).toBe(false);
    expect(await useConfirm(t, E, "delete_article", { slug: "b", site: "s" })).toBe(false);
    // key order does not matter
    expect(await useConfirm(t, E, "delete_article", { site: "s", slug: "a" })).toBe(true);
  });

  it("refuses an expired token", async () => {
    vi.useFakeTimers();
    const t = await createConfirm(E, "delete_article", { slug: "a" });
    vi.advanceTimersByTime(10 * 60 * 1000 + 1000);
    expect(await useConfirm(t, E, "delete_article", { slug: "a" })).toBe(false);
  });
});
