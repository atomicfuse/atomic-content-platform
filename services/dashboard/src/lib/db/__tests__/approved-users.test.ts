import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFindOne = vi.fn();
const mockUpdateOne = vi.fn();
const mockDeleteOne = vi.fn();
const mockCreateIndex = vi.fn();
const mockCollection = vi.fn(() => ({
  findOne: mockFindOne,
  updateOne: mockUpdateOne,
  deleteOne: mockDeleteOne,
  createIndex: mockCreateIndex,
  find: vi.fn(() => ({ sort: vi.fn().mockReturnThis(), toArray: vi.fn() })),
}));
const mockDb = { collection: mockCollection };

vi.mock("../../mongo.js", () => ({
  getMongoDb: vi.fn(() => Promise.resolve(mockDb)),
}));

import {
  getApprovedUser,
  upsertApprovedUser,
  removeApprovedUser,
  clearApprovedUsersCache,
} from "../approved-users.js";

describe("approved-users store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearApprovedUsersCache();
  });

  it("looks up by normalized email", async () => {
    mockFindOne.mockResolvedValueOnce(null);
    await getApprovedUser(" A@B.com");
    expect(mockCollection).toHaveBeenCalledWith("approved_users");
    expect(mockFindOne).toHaveBeenCalledWith(
      { email: "a@b.com" },
      { projection: { _id: 0 } },
    );
  });

  it("caches lookups (misses too) until cleared", async () => {
    mockFindOne.mockResolvedValue(null);
    await getApprovedUser("a@b.com");
    await getApprovedUser("a@b.com");
    expect(mockFindOne).toHaveBeenCalledTimes(1);
    clearApprovedUsersCache();
    await getApprovedUser("a@b.com");
    expect(mockFindOne).toHaveBeenCalledTimes(2);
  });

  it("upsert writes the row and clears the cache", async () => {
    mockFindOne.mockResolvedValue(null);
    await getApprovedUser("a@b.com");
    await upsertApprovedUser(" A@B.com", "viewer", "lead@atomiclabs.io");
    expect(mockUpdateOne).toHaveBeenCalledWith(
      { email: "a@b.com" },
      {
        $set: { email: "a@b.com", role: "viewer", added_by: "lead@atomiclabs.io" },
        $setOnInsert: { added_at: expect.any(Date) },
      },
      { upsert: true },
    );
    await getApprovedUser("a@b.com");
    expect(mockFindOne).toHaveBeenCalledTimes(2);
  });

  it("remove deletes the row and clears the cache", async () => {
    mockFindOne.mockResolvedValue(null);
    await getApprovedUser("a@b.com");
    await removeApprovedUser("A@b.com");
    expect(mockDeleteOne).toHaveBeenCalledWith({ email: "a@b.com" });
    await getApprovedUser("a@b.com");
    expect(mockFindOne).toHaveBeenCalledTimes(2);
  });

  it("does not cache a lookup that was running when the cache was cleared", async () => {
    let resolveFind: (v: unknown) => void = () => {};
    mockFindOne.mockImplementationOnce(
      () => new Promise((r) => { resolveFind = r; }),
    );
    const pending = getApprovedUser("a@b.com");
    await Promise.resolve();
    await Promise.resolve();
    clearApprovedUsersCache();
    resolveFind({ email: "a@b.com", role: "viewer" });
    await pending;
    mockFindOne.mockResolvedValueOnce(null);
    expect(await getApprovedUser("a@b.com")).toBeNull();
    expect(mockFindOne).toHaveBeenCalledTimes(2);
  });

  it("ensures the unique index once, before the first write", async () => {
    vi.resetModules();
    const fresh = await import("../approved-users.js");
    await fresh.upsertApprovedUser("a@b.com", "viewer", "lead@atomiclabs.io");
    await fresh.removeApprovedUser("a@b.com");
    await fresh.upsertApprovedUser("c@d.com", "editor", "lead@atomiclabs.io");
    expect(mockCreateIndex).toHaveBeenCalledTimes(1);
    expect(mockCreateIndex).toHaveBeenCalledWith({ email: 1 }, { unique: true });
  });
});
