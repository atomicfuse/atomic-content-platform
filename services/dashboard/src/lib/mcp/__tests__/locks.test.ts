import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeFakeDb } from "./fake-db";

const fake = makeFakeDb();
vi.mock("../../mongo", () => ({ getMongoDb: vi.fn(() => Promise.resolve(fake.db)) }));

import { withLock, LOCK_BUSY_MESSAGE } from "../locks";
import { UserError } from "../define-tool";
import { resetMcpIndexesForTests } from "../collections";

const MIN = 60_000;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("withLock", () => {
  beforeEach(() => {
    fake.cols.clear();
    resetMcpIndexesForTests();
  });
  afterEach(() => vi.useRealTimers());

  it("runs fn, returns its value and releases the lock", async () => {
    expect(await withLock("site-create", 10 * MIN, async () => 42)).toBe(42);
    expect(fake.cols.get("mcp_locks")!.docs).toHaveLength(0);
  });

  it("a second caller with waitMs 0 gets the UserError; after release it succeeds", async () => {
    const gate = deferred();
    const first = withLock("site-create", 10 * MIN, () => gate.promise);
    await vi.waitFor(() => expect(fake.cols.get("mcp_locks")?.docs).toHaveLength(1));

    const second = withLock("site-create", 10 * MIN, async () => "second");
    await expect(second).rejects.toBeInstanceOf(UserError);
    await expect(withLock("site-create", 10 * MIN, async () => "x")).rejects.toThrow(LOCK_BUSY_MESSAGE);
    expect(LOCK_BUSY_MESSAGE).toBe("Another site is being created right now; try again in a minute.");

    gate.resolve();
    await first;
    expect(await withLock("site-create", 10 * MIN, async () => "after")).toBe("after");
  });

  it("different lock names don't block each other", async () => {
    const gate = deferred();
    const first = withLock("a", MIN, () => gate.promise);
    await vi.waitFor(() => expect(fake.cols.get("mcp_locks")?.docs).toHaveLength(1));
    expect(await withLock("b", MIN, async () => "b")).toBe("b");
    gate.resolve();
    await first;
  });

  it("releases the lock when fn throws", async () => {
    await expect(
      withLock("site-create", MIN, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await withLock("site-create", MIN, async () => "ok")).toBe("ok");
  });

  it("takes over an expired lock, and the old holder's release doesn't free the new one", async () => {
    const oldGate = deferred();
    const old = withLock("site-create", 1_000, () => oldGate.promise);
    await vi.waitFor(() => expect(fake.cols.get("mcp_locks")?.docs).toHaveLength(1));
    // Simulate time passing: the lock is past its expiry.
    fake.cols.get("mcp_locks")!.docs[0]!.expires_at = new Date(Date.now() - 1);

    const newGate = deferred();
    const taker = withLock("site-create", 10 * MIN, () => newGate.promise);
    await vi.waitFor(() =>
      expect((fake.cols.get("mcp_locks")!.docs[0]!.expires_at as Date).getTime()).toBeGreaterThan(Date.now() + MIN),
    );

    oldGate.resolve();
    await old;
    // The new holder still owns it.
    await expect(withLock("site-create", MIN, async () => "x")).rejects.toThrow(LOCK_BUSY_MESSAGE);
    newGate.resolve();
    await taker;
    expect(await withLock("site-create", MIN, async () => "free")).toBe("free");
  });

  it("the same holder takes back a lock it still holds (a resumed job); another holder can't", async () => {
    // A crashed run left its lock behind, not yet expired.
    fake.db.collection("mcp_locks").docs.push({
      _id: "site-create",
      holder: "job:mcpjob_0000000000000001",
      expires_at: new Date(Date.now() + 5 * MIN),
      acquired_at: new Date(Date.now() - MIN),
    });
    await expect(withLock("site-create", 10 * MIN, async () => "other")).rejects.toThrow(LOCK_BUSY_MESSAGE);
    await expect(
      withLock("site-create", 10 * MIN, async () => "other job", { holder: "job:mcpjob_0000000000000002" }),
    ).rejects.toThrow(LOCK_BUSY_MESSAGE);

    let expiresWhileHeld = 0;
    const value = await withLock(
      "site-create",
      10 * MIN,
      async () => {
        expiresWhileHeld = (fake.cols.get("mcp_locks")!.docs[0]!.expires_at as Date).getTime();
        return "mine";
      },
      { holder: "job:mcpjob_0000000000000001" },
    );
    expect(value).toBe("mine");
    // Re-taking renews the ttl, and the lock is released afterwards.
    expect(expiresWhileHeld).toBeGreaterThan(Date.now() + 9 * MIN);
    expect(fake.cols.get("mcp_locks")!.docs).toHaveLength(0);
  });

  it("a named holder takes a free lock like anyone else, and it blocks other callers", async () => {
    const gate = deferred();
    const first = withLock("site-create", 10 * MIN, () => gate.promise, { holder: "job:mcpjob_0000000000000003" });
    await vi.waitFor(() => expect(fake.cols.get("mcp_locks")?.docs).toHaveLength(1));
    expect(fake.cols.get("mcp_locks")!.docs[0]!.holder).toBe("job:mcpjob_0000000000000003");
    await expect(withLock("site-create", 10 * MIN, async () => "x")).rejects.toThrow(LOCK_BUSY_MESSAGE);
    gate.resolve();
    await first;
    expect(fake.cols.get("mcp_locks")!.docs).toHaveLength(0);
  });

  it("polls every 2 s up to waitMs and gets the lock once it is released", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const first = withLock("site-create", 10 * MIN, () => gate.promise);
    await vi.advanceTimersByTimeAsync(0);

    let got = false;
    const waiter = withLock("site-create", 10 * MIN, async () => {
      got = true;
      return "waited";
    }, { waitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(4_100);
    expect(got).toBe(false);

    gate.resolve();
    await first;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await waiter).toBe("waited");
    expect(got).toBe(true);
  });

  it("gives up with the UserError after waitMs", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const first = withLock("site-create", 10 * MIN, () => gate.promise);
    await vi.advanceTimersByTimeAsync(0);

    const waiter = withLock("site-create", 10 * MIN, async () => "never", { waitMs: 5_000 });
    const settled = expect(waiter).rejects.toThrow(LOCK_BUSY_MESSAGE);
    await vi.advanceTimersByTimeAsync(6_000);
    await settled;
    gate.resolve();
    await first;
  });
});
