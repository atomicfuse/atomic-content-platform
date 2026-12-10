import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockUpdateOne = vi.fn();
const mockBulkWrite = vi.fn();
const mockFindOne = vi.fn();
const mockCreateIndex = vi.fn();
const mockToArray = vi.fn();
const mockFind = vi.fn(() => ({
  sort: vi.fn(() => ({ limit: vi.fn(() => ({ toArray: mockToArray })) })),
}));
const mockCollection = vi.fn(() => ({
  updateOne: mockUpdateOne,
  bulkWrite: mockBulkWrite,
  findOne: mockFindOne,
  createIndex: mockCreateIndex,
  find: mockFind,
}));
const mockDb = { collection: mockCollection };
const mockGetMongoDb = vi.fn(() => Promise.resolve(mockDb));

vi.mock("../../mongo.js", () => ({
  getMongoDb: (): Promise<typeof mockDb> => mockGetMongoDb(),
}));

import {
  recordGateEvent,
  listGateEvents,
  isGatePaused,
  readGatePauseState,
  setGatePaused,
  resetGateEventsState,
} from "../auth-gate-events.js";

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("auth-gate-events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetMongoDb.mockImplementation(() => Promise.resolve(mockDb));
    resetGateEventsState();
  });

  describe("recordGateEvent (batched)", () => {
    const anon = { kind: "would-block" as const, who: "anon", method: "GET", path: "/sites", ua: "UA" };
    type BulkOp = {
      updateOne: {
        filter: Record<string, unknown>;
        update: {
          $inc: { count: number };
          $min: { first_seen: Date };
          $max: { last_seen: Date };
          $set: Record<string, unknown>;
        };
        upsert: boolean;
      };
    };
    function ops(call = 0): BulkOp[] {
      return mockBulkWrite.mock.calls[call]?.[0] as BulkOp[];
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-10T23:30:00Z"));
      mockBulkWrite.mockResolvedValue({});
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("returns at once and writes nothing per request", async () => {
      const ret = recordGateEvent(anon);
      expect(ret).toBeUndefined();
      await flush();
      expect(mockBulkWrite).not.toHaveBeenCalled();
      expect(mockUpdateOne).not.toHaveBeenCalled();
    });

    it("100 records with the same key become one upsert with count 100 after the flush", async () => {
      for (let i = 0; i < 100; i++) {
        vi.setSystemTime(new Date(Date.UTC(2026, 11, 10, 23, 30, 0, i * 10)));
        recordGateEvent({ ...anon, ua: `UA ${i}` });
      }
      await vi.advanceTimersByTimeAsync(9_000);
      expect(mockBulkWrite).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(mockCollection).toHaveBeenCalledWith("auth_gate_events");
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
      expect(ops()).toEqual([
        {
          updateOne: {
            filter: { who: "anon", path: "/sites", day: "2026-12-10" },
            update: {
              $inc: { count: 100 },
              $min: { first_seen: new Date("2026-12-10T23:30:00.000Z") },
              $max: { last_seen: new Date("2026-12-10T23:30:00.990Z") },
              $set: { kind: "would-block", method: "GET", ua: "UA 99" },
            },
            upsert: true,
          },
        },
      ]);
      expect(mockBulkWrite.mock.calls[0]?.[1]).toEqual({ ordered: false });
    });

    it("flushes at most every 10 s, one bulkWrite per flush", async () => {
      recordGateEvent(anon);
      recordGateEvent({ ...anon, path: "/a" });
      recordGateEvent({ ...anon, who: "friend@gmail.com" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
      expect(ops()).toHaveLength(3);
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(2);
      expect(ops(1)).toHaveLength(1);
      // Nothing buffered: no more writes.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(2);
    });

    it("keeps separate rows per UTC day and per kind/reason", async () => {
      recordGateEvent(anon);
      recordGateEvent({ ...anon, kind: "blocked" });
      recordGateEvent({ ...anon, method: "POST", reason: "viewer-write" });
      vi.setSystemTime(new Date("2026-12-11T00:00:01Z"));
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(10_000);
      const all = ops();
      expect(all).toHaveLength(4);
      expect(all.map((o) => o.updateOne.filter.day)).toEqual([
        "2026-12-10",
        "2026-12-10",
        "2026-12-10",
        "2026-12-11",
      ]);
      expect(all[2]!.updateOne.update.$set).toEqual({
        kind: "would-block",
        method: "POST",
        ua: "UA",
        reason: "viewer-write",
      });
    });

    it("truncates a long user agent", async () => {
      recordGateEvent({ ...anon, ua: "x".repeat(1000) });
      await vi.advanceTimersByTimeAsync(10_000);
      expect((ops()[0]!.updateOne.update.$set.ua as string).length).toBeLessThanOrEqual(300);
    });

    it("flushes sign-ins within 2 s", async () => {
      recordGateEvent(anon);
      recordGateEvent({
        kind: "signed_in",
        who: "staff@atomiclabs.io",
        method: "GET",
        path: "/auth/signin",
        ua: "",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
      // The buffered would-block row goes out with it.
      expect(ops().map((o) => o.updateOne.filter.who)).toEqual(["anon", "staff@atomiclabs.io"]);
    });

    it("a refused sign-in is flushed within 2 s too", async () => {
      recordGateEvent({
        kind: "denied_signin",
        who: "friend@gmail.com",
        method: "GET",
        path: "/auth/signin",
        ua: "",
        reason: "not-approved",
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
    });

    it("caps the buffer at 5000 keys, counts the drops and logs once a minute", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      for (let i = 0; i < 5_000; i++) recordGateEvent({ ...anon, path: `/p${i}` });
      expect(errorSpy).not.toHaveBeenCalled();
      for (let i = 0; i < 30; i++) recordGateEvent({ ...anon, path: `/over${i}` });
      // An existing key still counts.
      recordGateEvent({ ...anon, path: "/p0" });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0]?.[0]).toContain("[auth-gate] event buffer full");
      await vi.advanceTimersByTimeAsync(10_000);
      const all = ops();
      expect(all).toHaveLength(5_000);
      expect(all[0]!.updateOne.update.$inc.count).toBe(2);
      expect(all.some((o) => String(o.updateOne.filter.path).startsWith("/over"))).toBe(false);
      // The buffer is empty again, so new keys are accepted.
      recordGateEvent({ ...anon, path: "/after" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(ops(1)).toHaveLength(1);
      // Drops within the same minute are not logged again.
      for (let i = 0; i < 5_000; i++) recordGateEvent({ ...anon, path: `/q${i}` });
      recordGateEvent({ ...anon, path: "/over-again" });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      // A minute later (the clock only: the buffer is still full) the next drop logs
      // every drop since the last line: 29 + 1 + 1.
      vi.setSystemTime(Date.now() + 60_000);
      recordGateEvent({ ...anon, path: "/over-later" });
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy.mock.calls[1]?.[0]).toContain("31 dropped");
      errorSpy.mockRestore();
    });

    it("swallows and logs a flush error, then keeps working", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockBulkWrite.mockRejectedValueOnce(new Error("HandshakeError"));
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
      expect(errorSpy).toHaveBeenCalledWith(
        "[auth-gate] event flush failed (1 rows dropped)",
        expect.objectContaining({ message: "HandshakeError" }),
      );
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(2);
      expect(ops(1)[0]!.updateOne.update.$inc.count).toBe(1);
      errorSpy.mockRestore();
    });

    it("never throws or rejects when Mongo is down", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetMongoDb.mockImplementation(() => Promise.reject(new Error("down")));
      expect(() => recordGateEvent(anon)).not.toThrow();
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("does not start a second flush while one is still running", async () => {
      let release: () => void = () => {};
      mockBulkWrite.mockImplementationOnce(
        () => new Promise<void>((r) => {
          release = r;
        }),
      );
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
      recordGateEvent({ ...anon, path: "/b" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(1);
      release();
      await flush();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockBulkWrite).toHaveBeenCalledTimes(2);
      expect(ops(1)[0]!.updateOne.filter.path).toBe("/b");
    });

    it("creates the indexes once per process", async () => {
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(10_000);
      recordGateEvent(anon);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockCreateIndex).toHaveBeenCalledWith(
        { who: 1, path: 1, day: 1 },
        { unique: true },
      );
      expect(mockCreateIndex).toHaveBeenCalledWith(
        { last_seen: 1 },
        { expireAfterSeconds: 30 * 24 * 60 * 60 },
      );
      expect(mockCreateIndex).toHaveBeenCalledTimes(2);
    });

    it("schedules one flush timer and leaves none behind after the flush", async () => {
      recordGateEvent(anon);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("isGatePaused reads the settings doc and caches it 30 s", async () => {
    mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
    expect(await isGatePaused()).toBe(true);
    expect(await isGatePaused()).toBe(true);
    expect(mockFindOne).toHaveBeenCalledTimes(1);
    expect(mockCollection).toHaveBeenCalledWith("auth_gate_settings");
  });

  it("isGatePaused returns false when no doc exists", async () => {
    mockFindOne.mockResolvedValue(null);
    expect(await isGatePaused()).toBe(false);
  });

  it("isGatePaused returns false on error", async () => {
    mockGetMongoDb.mockImplementation(() => Promise.reject(new Error("down")));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isGatePaused()).toBe(false);
    errorSpy.mockRestore();
  });

  describe("a stalled pause lookup", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("times out after 1500 ms as not paused, and caches that like an error", async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFindOne.mockReturnValue(new Promise(() => {})); // never settles
      let settled = false;
      const pending = isGatePaused().then((v) => {
        settled = true;
        return v;
      });
      await vi.advanceTimersByTimeAsync(1_499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe(false);
      expect(errorSpy).toHaveBeenCalledWith(
        "[auth-gate] pause lookup failed",
        expect.objectContaining({ message: expect.stringContaining("timed out") }),
      );
      // Cached: the next call within 30 s returns at once without asking Mongo.
      expect(await isGatePaused()).toBe(false);
      expect(mockFindOne).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it("times out when getting the Mongo client itself stalls", async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetMongoDb.mockImplementation(() => new Promise(() => {}));
      const pending = isGatePaused();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await pending).toBe(false);
      errorSpy.mockRestore();
    });

    it("a timeout is cached 5 s, then the lookup is retried", async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFindOne.mockReturnValueOnce(new Promise(() => {}));
      const pending = isGatePaused();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await pending).toBe(false);
      mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
      vi.advanceTimersByTime(3_400); // 4.9 s after the lookup started
      expect(await isGatePaused()).toBe(false);
      expect(mockFindOne).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(200);
      expect(await isGatePaused()).toBe(true);
      expect(mockFindOne).toHaveBeenCalledTimes(2);
      errorSpy.mockRestore();
    });

    it("a real error is still cached 30 s", async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFindOne.mockRejectedValueOnce(new Error("down"));
      expect(await isGatePaused()).toBe(false);
      mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
      vi.advanceTimersByTime(5_100);
      expect(await isGatePaused()).toBe(false);
      expect(mockFindOne).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(25_000);
      expect(await isGatePaused()).toBe(true);
      expect(mockFindOne).toHaveBeenCalledTimes(2);
      errorSpy.mockRestore();
    });

    it("leaves no timer behind when the lookup answers in time", async () => {
      vi.useFakeTimers();
      mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
      expect(await isGatePaused()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("readGatePauseState (for the Access page)", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("reports true or false when the lookup answers", async () => {
      mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
      expect(await readGatePauseState()).toEqual({ paused: true });
      resetGateEventsState();
      mockFindOne.mockResolvedValue(null);
      expect(await readGatePauseState()).toEqual({ paused: false });
    });

    it("reports null, never false, when the lookup fails", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetMongoDb.mockImplementation(() => Promise.reject(new Error("down")));
      expect(await readGatePauseState()).toEqual({ paused: null });
      // The middleware's read of the same failure is still "not paused".
      expect(await isGatePaused()).toBe(false);
      errorSpy.mockRestore();
    });

    it("reports null when the lookup times out", async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFindOne.mockReturnValue(new Promise(() => {}));
      const pending = readGatePauseState();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await pending).toEqual({ paused: null });
      expect(await isGatePaused()).toBe(false);
      errorSpy.mockRestore();
    });

    it("shares the 30 s cache with isGatePaused", async () => {
      mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
      expect(await isGatePaused()).toBe(true);
      expect(await readGatePauseState()).toEqual({ paused: true });
      expect(mockFindOne).toHaveBeenCalledTimes(1);
    });

    it("after a successful save it reports the saved value", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFindOne.mockRejectedValueOnce(new Error("down"));
      expect(await readGatePauseState()).toEqual({ paused: null });
      await setGatePaused(false, "lead@atomiclabs.io");
      expect(await readGatePauseState()).toEqual({ paused: false });
      errorSpy.mockRestore();
    });
  });

  it("setGatePaused rejects when the write fails and leaves the cache alone", async () => {
    mockFindOne.mockResolvedValue({ _id: "gate", paused: true });
    expect(await isGatePaused()).toBe(true);
    mockUpdateOne.mockRejectedValueOnce(new Error("HandshakeError"));
    await expect(setGatePaused(false, "lead@atomiclabs.io")).rejects.toThrow("HandshakeError");
    expect(await isGatePaused()).toBe(true);
  });

  it("setGatePaused writes the doc and refreshes the cache at once", async () => {
    mockFindOne.mockResolvedValue({ _id: "gate", paused: false });
    expect(await isGatePaused()).toBe(false);
    await setGatePaused(true, "lead@atomiclabs.io");
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { _id: "gate" },
      { $set: { paused: true, by: "lead@atomiclabs.io", at: expect.any(Date) } },
      { upsert: true },
    );
    expect(await isGatePaused()).toBe(true);
    expect(mockFindOne).toHaveBeenCalledTimes(1);
  });

  it("listGateEvents queries the last N days, newest first", async () => {
    mockToArray.mockResolvedValue([]);
    await listGateEvents({ sinceDays: 3 });
    const filter = (mockFind.mock.calls[0] as unknown[])[0] as {
      last_seen: { $gte: Date };
    };
    const ageMs = Date.now() - filter.last_seen.$gte.getTime();
    expect(ageMs).toBeGreaterThanOrEqual(3 * 24 * 60 * 60 * 1000 - 1000);
    expect(ageMs).toBeLessThanOrEqual(3 * 24 * 60 * 60 * 1000 + 1000);
  });

  it("listGateEvents filters by kinds when given", async () => {
    mockToArray.mockResolvedValue([]);
    await listGateEvents({ sinceDays: 30, kinds: ["signed_in", "denied_signin"] });
    const filter = (mockFind.mock.calls[0] as unknown[])[0] as {
      kind?: { $in: string[] };
    };
    expect(filter.kind).toEqual({ $in: ["signed_in", "denied_signin"] });
  });

  it("listGateEvents without kinds does not filter by kind", async () => {
    mockToArray.mockResolvedValue([]);
    await listGateEvents({ sinceDays: 3 });
    const filter = (mockFind.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(filter).not.toHaveProperty("kind");
  });
});
