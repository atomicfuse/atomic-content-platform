import { describe, it, expect } from "vitest";
import { buildRevisionSystemPrompt, buildRevisionUserPrompt } from "../agents/article-regeneration/prompts.js";
import type { SiteBrief } from "../types.js";

const brief: SiteBrief = {
  audience: "Car enthusiasts",
  tone: "Confident, conversational",
  article_types: { standard: 100 },
  topics: ["News", "Electric Cars"],
  seo_keywords_focus: ["ev news"],
  content_guidelines: ["Write as Rafael, a former mechanic"],
  review_percentage: 0,
  schedule: { articles_per_week: 3, preferred_days: ["Monday"], preferred_time: "10:00" },
};

describe("buildRevisionSystemPrompt", () => {
  const system = buildRevisionSystemPrompt({ siteName: "carsnewsmag", brief });

  it("applies the shared human-writing rules", () => {
    expect(system).toContain("## Write Like a Person");
    expect(system).toContain("tapestry");
  });

  it("puts the site persona above the default voice", () => {
    expect(system).toContain("HIGHEST PRIORITY");
    expect(system).toContain("- Write as Rafael, a former mechanic");
  });

  it("keeps the reviewer feedback out of the article", () => {
    expect(system).toContain("Never mention the feedback");
  });
});

describe("buildRevisionUserPrompt", () => {
  it("labels the feedback as private", () => {
    const user = buildRevisionUserPrompt({ originalArticle: "Body", reviewerNotes: "Too long", frontmatter: { title: "T", tags: ["News"] } });
    expect(user).toContain("Too long");
    expect(user).toContain("readers never see");
  });
});
