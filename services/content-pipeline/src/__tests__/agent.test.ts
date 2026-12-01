import { describe, it, expect, vi, beforeEach } from "vitest";
import { runContentGeneration, ensureTopicTag } from "../agents/content-generation/agent.js";
import type { AgentConfig } from "../lib/config.js";

// Mock aggregator API client (v2)
vi.mock("../agents/content-generation/api-client.js", () => ({
  getContent: vi.fn().mockResolvedValue({
    items: [{
      id: "item-1",
      url: "https://example.com/test-article",
      title: "Test Article",
      description: "A test article description.",
      summary: "This is a detailed summary of the test article with enough content to pass the minimum length check for processing.",
      thumbnail: { url: "https://img.com/hero.jpg" },
      content_type: "article",
      vertical: { name: "Tech" },
      categories: [{ name: "Technology" }],
      tags: [{ name: "AI" }],
      audience_types: [{ name: "Adult 25-44" }],
      source: { name: "TechNews" },
      published_at: "2026-03-30T10:00:00Z",
      language: "EN",
    }],
    total_count: 1,
    total_returned: 1,
    page: 1,
    page_size: 20,
    total_pages: 1,
  }),
  getSettings: vi.fn().mockResolvedValue({
    classification: { factual_tags: [] },
    enrichment: { batch_size: 20 },
  }),
  resolveTopicTagIds: vi.fn().mockResolvedValue([]),
}));

vi.mock("../lib/site-brief.js", () => ({
  readSiteBrief: vi.fn().mockResolvedValue({
    domain: "coolnews.dev",
    siteName: "CoolNews",
    group: "premium-ads",
    brief: {
      audience: "Tech readers",
      tone: "Conversational",
      article_types: { standard: 100 },
      topics: ["AI"],
      seo_keywords_focus: ["tech"],
      content_guidelines: ["Be clear"],
      review_percentage: 0,
      schedule: { articles_per_week: 3, preferred_days: [], preferred_time: "10:00" },
      vertical: "Tech",
      audience_type: "Adult 25-44",
      language: "EN",
    },
  }),
}));

vi.mock("../lib/ai.js", () => ({
  generateContent: vi.fn().mockResolvedValue({
    text: JSON.stringify({
      title: "Generated Title",
      slug: "generated-title",
      description: "A description.",
      type: "standard",
      tags: ["AI", "tech"],
      body: "This is a generated article body with enough words to pass the minimum word count validation check that requires at least fifty words in the article body content before it can be accepted by the content generation pipeline quality gate for further processing and final publication on the target site.",
    }),
    usage: { inputTokens: 200, outputTokens: 800, estimated: false },
  }),
}));

// Brand-safety screen: safe by default so the AI mock sequences above stay
// dedicated to article generation; individual tests override it.
vi.mock("../lib/story-screen.js", () => ({
  screenSourceStory: vi.fn().mockResolvedValue({
    verdict: { safe: true, category: "none", reason: "tech news" },
    cached: false,
  }),
  isKnownUnsafeStory: vi.fn().mockReturnValue(false),
}));

vi.mock("../costs/recorder.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../costs/recorder.js")>()),
  recordTextUsage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("openai", () => ({
  default: vi.fn().mockImplementation(() => ({
    chat: {
      completions: {
        create: vi.fn().mockResolvedValue({
          choices: [{
            message: {
              content: JSON.stringify({
                title: "Generated Title",
                slug: "generated-title",
                description: "A description.",
                type: "standard",
                tags: ["AI", "tech"],
                body: "This is a generated article body with enough words to pass the minimum word count validation check that requires at least fifty words in the article body content before it can be accepted by the content generation pipeline quality gate for further processing and final publication on the target site.",
              }),
            },
          }],
        }),
      },
    },
  })),
}));

vi.mock("../lib/writer.js", () => ({
  writeArticle: vi.fn().mockResolvedValue(undefined),
  writeAsset: vi.fn().mockResolvedValue(undefined),
  writeArticleBatch: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../agents/content-generation/n8n-image.js", () => ({
  requestImageFromN8n: vi.fn().mockResolvedValue({ ok: false, reason: "disabled-in-test" }),
  processN8nImageResult: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../agents/content-quality/scorer.js", () => ({
  scoreArticle: vi.fn().mockResolvedValue({
    overallScore: 82,
    breakdown: {
      seo_quality: 85,
      tone_match: 90,
      content_length: 75,
      factual_accuracy: 80,
      keyword_relevance: 80,
    },
    note: "Good quality article with strong tone match.",
  }),
  resolveStatus: vi.fn().mockImplementation((score: number, threshold?: number) => {
    const t = threshold ?? 75;
    return score >= t ? "published" : "review";
  }),
}));

// Mock duplicate check — no existing articles
vi.mock("node:fs/promises", () => ({
  readdir: vi.fn().mockResolvedValue([]),
  readFile: vi.fn().mockResolvedValue(""),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
}));

const config: AgentConfig = {
  github: { token: "token", repo: "owner/repo" },
  networkRepo: "owner/repo",
  localNetworkPath: "/tmp/network",
  geminiApiKey: undefined,
  contentAggregatorUrl: "https://content-aggregator-v2-34cd--atomic.cloudgrid.io",
  port: 8080,
  notifications: {},
};

describe("runContentGeneration", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns batch result with created status", async () => {
    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    expect(result.siteDomain).toBe("coolnews.dev");
    expect(result.requested).toBe(3);
    expect(result.totalSourced).toBe(1);
    expect(result.duplicateCount).toBe(0);
    expect(result.availableNew).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe("created");
    expect(result.results[0]!.slug).toBe("generated-title");
    expect(result.results[0]!.path).toContain("coolnews.dev/articles/generated-title.md");
  });

  it("saves the article under a brand-safe slug when the AI's slug has unsafe words", async () => {
    const { generateContent } = await import("../lib/ai.js");
    const article = {
      title: "Teens and Body Image", slug: "eating-disorders-teens", description: "A description.", type: "standard", tags: ["AI", "tech"],
      body: "This is a generated article body with enough words to pass the minimum word count validation check that requires at least fifty words in the article body content before it can be accepted by the content generation pipeline quality gate for further processing and final publication on the target site.",
    };
    vi.mocked(generateContent)
      .mockResolvedValueOnce({ text: JSON.stringify(article), usage: { inputTokens: 1, outputTokens: 1, estimated: false } } as never)
      // AI reviewer on the original slug, the rewrite, then the reviewer on the rewrite.
      .mockResolvedValueOnce({ text: '{"safe": false, "words": ["eating", "disorders"]}', usage: { inputTokens: 1, outputTokens: 1, estimated: false } } as never)
      .mockResolvedValueOnce({ text: "teen-wellness-and-body-image", usage: { inputTokens: 1, outputTokens: 1, estimated: false } } as never)
      .mockResolvedValueOnce({ text: '{"safe": true, "words": []}', usage: { inputTokens: 1, outputTokens: 1, estimated: false } } as never);
    const result = await runContentGeneration({ siteDomain: "coolnews.dev" }, config);
    expect(result.results[0]!.slug).toBe("teen-wellness-and-body-image");
    expect(result.results[0]!.path).toContain("coolnews.dev/articles/teen-wellness-and-body-image.md");
  });

  it("returns skipped when all source URLs already exist", async () => {
    const { readdir, readFile } = await import("node:fs/promises");

    // First call: readdir for getAllExistingArticles
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.mocked(readdir).mockResolvedValueOnce(["existing.md"] as any);
    // First readFile: dedup-index.json attempt (empty → falls through to full scan)
    vi.mocked(readFile).mockResolvedValueOnce("");
    // Second readFile: site.yaml for getSiteBrief (empty → falls through to mock)
    vi.mocked(readFile).mockResolvedValueOnce("");
    // Third readFile: existing.md for getAllExistingArticles (gray-matter format)
    // URL must match the mock item's URL for dedup to work
    vi.mocked(readFile).mockResolvedValueOnce(
      `---\ntitle: Test Article\nsource_url: https://example.com/test-article\n---\nBody`,
    );

    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe("skipped");
    expect(result.results[0]!.reason).toBe("all items already processed");
    expect(result.duplicateCount).toBe(1);
    expect(result.availableNew).toBe(0);
  });

  it("skips items whose aggregator id is already in the dedup index", async () => {
    const { readFile } = await import("node:fs/promises");
    // Dedup index (v2) knows this item id even though its URL and title differ
    // — e.g. the same story was already generated via a different query that
    // returned a syndicated URL variant. (Path-aware mock: site.yaml is also
    // read through fs.readFile before the dedup index.)
    vi.mocked(readFile).mockImplementation(async (p) =>
      String(p).endsWith("dedup-index.json")
        ? JSON.stringify({
            version: 2,
            urls: ["some-other.com/url"],
            titles: ["a rewritten seo title"],
            ids: ["item-1"],
          })
        : "",
    );

    try {
      const result = await runContentGeneration(
        { siteDomain: "coolnews.dev" },
        config,
      );

      expect(result.results).toHaveLength(1);
      expect(result.results[0]!.status).toBe("skipped");
      expect(result.duplicateCount).toBe(1);
    } finally {
      // clearAllMocks resets calls, not implementations — restore the default.
      vi.mocked(readFile).mockImplementation(async () => "");
    }
  });

  it("writes publishDate with the time, so same-day articles sort newest first", async () => {
    const result = await runContentGeneration({ siteDomain: "coolnews.dev" }, config);
    const created = result.results.find((r) => r.status === "created");
    const written = created?._pendingArticle?.content ?? "";
    expect(written).toMatch(/publishDate: '?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z'?/);
  });

  it("records the original aggregator title as source_title in frontmatter", async () => {
    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    const created = result.results.find((r) => r.status === "created");
    const writtenContent = created?._pendingArticle?.content ?? "";
    // item.title is "Test Article"; the generated (rewritten) title is
    // "Generated Title". Cross-run title dedup compares aggregator titles, so
    // the ORIGINAL must be persisted.
    expect(writtenContent).toContain("source_title: Test Article");
    expect(writtenContent).toContain("source_item_id: item-1");
  });

  it("respects count parameter to limit articles", async () => {
    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev", count: 1 },
      config,
    );

    expect(result.requested).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe("created");
  });

  it("sets status based on quality score vs threshold", async () => {
    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    const created = result.results.find((r) => r.status === "created");
    const writtenContent = created?._pendingArticle?.content ?? "";
    // Mock scorer returns 82, default threshold is 40 → published
    expect(writtenContent).toContain("status: published");
  });

  it("includes quality score in frontmatter", async () => {
    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    const created = result.results.find((r) => r.status === "created");
    const writtenContent = created?._pendingArticle?.content ?? "";
    expect(writtenContent).toContain("quality_score: 82");
    expect(writtenContent).toContain("quality_note:");
  });

  it("includes quality score in result", async () => {
    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    expect(result.results[0]!.qualityScore).toBe(82);
    expect(result.results[0]!.articleStatus).toBe("published");
  });

  it("flags article for review when score is below threshold", async () => {
    const { resolveStatus: resolveStatusMock } = await import("../agents/content-quality/scorer.js");
    vi.mocked(resolveStatusMock).mockReturnValueOnce("review");

    const result = await runContentGeneration(
      { siteDomain: "coolnews.dev" },
      config,
    );

    expect(result.results[0]!.articleStatus).toBe("review");
  });

  it("skips a source story the brand-safety screen rejects, without writing an article", async () => {
    const { screenSourceStory } = await import("../lib/story-screen.js");
    const { generateContent } = await import("../lib/ai.js");
    vi.mocked(screenSourceStory).mockResolvedValueOnce({
      verdict: { safe: false, category: "crime", reason: "real-world shooting" },
      cached: false,
    });

    const result = await runContentGeneration({ siteDomain: "coolnews.dev" }, config);

    expect(result.results[0]!.status).toBe("skipped");
    expect(result.results[0]!.reason).toBe("brand safety: crime — real-world shooting");
    expect(generateContent).not.toHaveBeenCalled();
  });

  it("writes the article as before when the screen fails open (null)", async () => {
    const { screenSourceStory } = await import("../lib/story-screen.js");
    vi.mocked(screenSourceStory).mockResolvedValueOnce(null);

    const result = await runContentGeneration({ siteDomain: "coolnews.dev" }, config);

    expect(result.results[0]!.status).toBe("created");
  });

  it("records the screen's AI cost when it made a call", async () => {
    const { screenSourceStory } = await import("../lib/story-screen.js");
    const { recordTextUsage } = await import("../costs/recorder.js");
    vi.mocked(screenSourceStory).mockResolvedValueOnce({
      verdict: { safe: true, category: "none", reason: "ok" },
      cached: false,
      model: "claude-sonnet-5-5",
      usage: { inputTokens: 321, outputTokens: 12, estimated: false },
    });

    await runContentGeneration({ siteDomain: "coolnews.dev" }, config);

    expect(recordTextUsage).toHaveBeenCalledWith(
      expect.objectContaining({ siteDomain: "coolnews.dev", model: "claude-sonnet-5-5", inputTokens: 321, outputTokens: 12 }),
    );
  });

  it("never takes a candidate slot for a story already known to be unsafe", async () => {
    const { isKnownUnsafeStory, screenSourceStory } = await import("../lib/story-screen.js");
    vi.mocked(isKnownUnsafeStory).mockReturnValueOnce(true);

    const result = await runContentGeneration({ siteDomain: "coolnews.dev" }, config);

    expect(screenSourceStory).not.toHaveBeenCalled();
    expect(result.results.every((r) => r.status !== "created")).toBe(true);
  });
});

describe("ensureTopicTag", () => {
  it("returns tags unchanged when a tag already matches a topic", () => {
    const result = ensureTopicTag(["AI", "machine learning"], ["AI", "gadgets"], "Some Title");
    expect(result).toEqual(["AI", "machine learning"]);
  });

  it("matches topics case-insensitively", () => {
    const result = ensureTopicTag(["ai", "deep learning"], ["AI", "gadgets"], "Some Title");
    expect(result).toEqual(["ai", "deep learning"]);
  });

  it("prepends matching topic when title contains a topic keyword", () => {
    const result = ensureTopicTag(["deep learning", "neural nets"], ["AI", "gadgets"], "New AI Model Released");
    expect(result).toEqual(["AI", "deep learning", "neural nets"]);
  });

  it("prepends matching topic found in existing tags", () => {
    const result = ensureTopicTag(["cool gadgets", "reviews"], ["AI", "gadgets"], "Best Devices of 2026");
    expect(result).toEqual(["gadgets", "cool gadgets", "reviews"]);
  });

  it("falls back to first topic when no match found", () => {
    const result = ensureTopicTag(["sports", "football"], ["AI", "gadgets"], "Big Game Tonight");
    expect(result).toEqual(["AI", "sports", "football"]);
  });

  it("handles empty generated tags by prepending first topic", () => {
    const result = ensureTopicTag([], ["AI", "gadgets"], "Some Title");
    expect(result).toEqual(["AI"]);
  });

  it("returns generated tags unchanged when topics array is empty", () => {
    const result = ensureTopicTag(["tech", "news"], [], "Some Title");
    expect(result).toEqual(["tech", "news"]);
  });
});
