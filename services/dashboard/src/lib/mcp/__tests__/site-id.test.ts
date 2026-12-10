// @vitest-environment node
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: async (): Promise<unknown> => ({
    sites: [
      { domain: "wagnotes", custom_domain: "wagnotes.com", status: "Live" },
      { domain: "staging-only", custom_domain: null, status: "Staging" },
    ],
  }),
}));

import { resolveSiteId } from "../site-id";

describe("resolveSiteId", () => {
  it("resolves a full URL with www, caps and trailing slash", async () => {
    expect(await resolveSiteId("https://www.WagNotes.com/")).toBe("wagnotes");
  });
  it("resolves a domain", async () => {
    expect(await resolveSiteId("wagnotes.com")).toBe("wagnotes");
  });
  it("resolves a slug", async () => {
    expect(await resolveSiteId("wagnotes")).toBe("wagnotes");
    expect(await resolveSiteId("staging-only")).toBe("staging-only");
  });
  it("rejects an unknown site with a message the person sees", async () => {
    await expect(resolveSiteId("nope")).rejects.toThrow("No site called nope");
  });
  it("rejects an empty input", async () => {
    await expect(resolveSiteId("  ")).rejects.toThrow("No site called");
  });
});
