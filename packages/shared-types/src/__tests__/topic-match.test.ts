import { describe, expect, it } from "vitest";
import { articleBelongsToTopic, topicSlug } from "../topic-match.js";

describe("topicSlug", () => {
  it("lowercases and turns whitespace into dashes", () => {
    expect(topicSlug("Cat Food  & Nutrition")).toBe("cat-food-&-nutrition");
  });
});

describe("articleBelongsToTopic", () => {
  it("matches an explicit topic by slug or display name", () => {
    const a = { topics: ["Cat Food & Nutrition"], tags: [] };
    expect(articleBelongsToTopic(a, "cat-food-&-nutrition", "x")).toBe(true);
    expect(articleBelongsToTopic(a, "other", "cat food & nutrition")).toBe(true);
  });

  it("topics win over tags", () => {
    const a = { topics: ["Cat Toys"], tags: ["cat-food"] };
    expect(articleBelongsToTopic(a, "cat-food", "Cat Food")).toBe(false);
  });

  it("falls back to tag slugs when there are no topics", () => {
    expect(articleBelongsToTopic({ tags: ["Party Treats"] }, "party-treats", "Party Treats")).toBe(true);
    expect(articleBelongsToTopic({ topics: [], tags: ["x"] }, "x", "X")).toBe(true);
  });
});
