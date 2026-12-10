import { describe, it, expect } from "vitest";
import * as local from "@/lib/topic-match";

/**
 * The dashboard keeps its own copy of packages/shared-types/src/topic-match.ts
 * (its Docker build has no workspace). This checks the two agree.
 *
 * The shared file is imported through a variable on purpose: a literal path
 * would pull it into the dashboard's tsc program, and `next build` in the
 * Docker image (service folder only) would fail to find it.
 */
const SHARED_PATH = "../../../../../packages/shared-types/src/topic-match";

async function loadShared(): Promise<typeof local> {
  return (await import(/* @vite-ignore */ SHARED_PATH)) as typeof local;
}

const SLUG_CASES: readonly string[] = [
  "Dogs",
  "Puppy Care",
  "  Leading and trailing  ",
  "Multi   space\tand\ttabs",
  "already-a-slug",
  "MiXeD CaSe Topic",
  "Café & Crème",
  "",
];

interface BelongsCase {
  article: { topics?: string[]; tags: string[] };
  slug: string;
  display: string;
}

const BELONGS_CASES: readonly BelongsCase[] = [
  { article: { topics: ["Puppy Care"], tags: [] }, slug: "puppy-care", display: "Puppy Care" },
  { article: { topics: ["puppy care"], tags: [] }, slug: "other", display: "Puppy Care" },
  { article: { topics: ["Cats"], tags: ["dogs"] }, slug: "dogs", display: "Dogs" },
  { article: { topics: [], tags: ["Dog Food"] }, slug: "dog-food", display: "Dog Food" },
  { article: { tags: ["Dog Food"] }, slug: "DOG-FOOD", display: "x" },
  { article: { tags: [] }, slug: "dogs", display: "Dogs" },
  { article: { topics: ["Birds"], tags: [] }, slug: "fish", display: "Fish" },
  { article: { topics: ["Big  Birds"], tags: [] }, slug: "big-birds", display: "Big Birds" },
];

describe("topic-match parity with packages/shared-types", () => {
  it("topicSlug gives identical results", async () => {
    const shared = await loadShared();
    for (const name of SLUG_CASES) {
      expect(local.topicSlug(name), JSON.stringify(name)).toBe(shared.topicSlug(name));
    }
  });

  it("articleBelongsToTopic gives identical results", async () => {
    const shared = await loadShared();
    for (const c of BELONGS_CASES) {
      expect(local.articleBelongsToTopic(c.article, c.slug, c.display), JSON.stringify(c)).toBe(
        shared.articleBelongsToTopic(c.article, c.slug, c.display),
      );
    }
  });

  it("the fixture exercises both outcomes", () => {
    const results = BELONGS_CASES.map((c) => local.articleBelongsToTopic(c.article, c.slug, c.display));
    expect(results).toContain(true);
    expect(results).toContain(false);
  });
});
