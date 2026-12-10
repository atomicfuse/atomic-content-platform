import { describe, expect, it } from "vitest";
import { safeCallbackPath } from "../safe-callback";

describe("safeCallbackPath", () => {
  it("keeps same-origin paths", () => {
    expect(safeCallbackPath("/sites/x?a=1")).toBe("/sites/x?a=1");
    expect(safeCallbackPath("/api/mcp/oauth/authorize?client_id=a&b=c")).toBe(
      "/api/mcp/oauth/authorize?client_id=a&b=c",
    );
  });

  it.each(["//evil.com", "/\\evil.com", "https://evil.com", "javascript:alert(1)", "", "/\t/evil.com"])(
    "rejects %j",
    (raw) => {
      expect(safeCallbackPath(raw)).toBe("/");
    },
  );

  it("rejects null", () => {
    expect(safeCallbackPath(null)).toBe("/");
  });
});
