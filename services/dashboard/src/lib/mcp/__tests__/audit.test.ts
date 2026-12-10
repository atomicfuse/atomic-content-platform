import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

import { writeAudit, listAudit } from "../audit";
import { resetMcpIndexesForTests } from "../collections";

describe("audit", () => {
  beforeEach(() => {
    fake.cols.clear();
    resetMcpIndexesForTests();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("redacts sensitive keys, including nested ones", async () => {
    await writeAudit({
      email: "staff@atomiclabs.io", tool: "t", ok: true, ms: 5,
      input: { apiKey: "x", slug: "y", nested: { Password: "p", list: [{ access_token: "z", n: 1 }] } },
    });
    const row = fake.cols.get("mcp_audit")!.docs[0]!;
    expect(row.input).toEqual({
      apiKey: "[redacted]", slug: "y", nested: { Password: "[redacted]", list: [{ access_token: "[redacted]", n: 1 }] },
    });
  });

  it("never throws on a Mongo error", async () => {
    fake.db.collection("mcp_audit").failInsert = true;
    await expect(writeAudit({ email: "a@b.c", tool: "t", input: {}, ok: false, error: "boom", ms: 1 })).resolves.toBeUndefined();
  });

  it("lists newest first, filtered by email, limited", async () => {
    vi.useFakeTimers();
    for (const [email, tool] of [["staff@atomiclabs.io", "one"], ["friend@gmail.com", "two"], ["staff@atomiclabs.io", "three"]] as const) {
      vi.advanceTimersByTime(1000);
      await writeAudit({ email, tool, input: {}, ok: true, ms: 1 });
    }
    vi.useRealTimers();
    expect((await listAudit({ limit: 10 })).map((r) => r.tool)).toEqual(["three", "two", "one"]);
    expect((await listAudit({ email: "staff@atomiclabs.io", limit: 10 })).map((r) => r.tool)).toEqual(["three", "one"]);
    expect(await listAudit({ limit: 1 })).toHaveLength(1);
  });
});
