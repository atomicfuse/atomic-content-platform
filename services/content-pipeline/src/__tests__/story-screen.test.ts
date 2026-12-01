import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../lib/ai.js", () => ({
  generateContent: vi.fn(),
}));

import { generateContent } from "../lib/ai.js";
import {
  parseStoryVerdict,
  storyScreenPrompt,
  screenSourceStory,
  isKnownUnsafeStory,
  clearStoryScreenCache,
  STORY_SCREEN_CACHE_MAX,
} from "../lib/story-screen.js";

function aiReply(text: string): Awaited<ReturnType<typeof generateContent>> {
  return {
    text,
    usage: { inputTokens: 300, outputTokens: 20, estimated: false },
    model: "claude-sonnet-5-5",
    provider: "anthropic",
  };
}

const story = {
  id: "item-1",
  title: "Man arrested after downtown shooting",
  description: "Police say a suspect is in custody.",
  summary: "A man was arrested on Tuesday after a shooting downtown left two people injured.",
};

describe("parseStoryVerdict", () => {
  it("reads plain JSON", () => {
    expect(parseStoryVerdict('{"safe": false, "category": "crime", "reason": "real shooting"}')).toEqual({
      safe: false,
      category: "crime",
      reason: "real shooting",
    });
  });

  it("reads JSON inside a code fence or surrounding text", () => {
    expect(parseStoryVerdict('Here:\n```json\n{"safe": true, "category": "none", "reason": "recipe"}\n```')).toEqual({
      safe: true,
      category: "none",
      reason: "recipe",
    });
  });

  it("defaults category and reason when missing", () => {
    expect(parseStoryVerdict('{"safe": true}')).toEqual({ safe: true, category: "none", reason: "" });
  });

  it("returns null for unreadable answers", () => {
    expect(parseStoryVerdict("I think it is fine")).toBeNull();
    expect(parseStoryVerdict('{"category": "crime"}')).toBeNull();
    expect(parseStoryVerdict('{"safe": "no"}')).toBeNull();
  });
});

describe("storyScreenPrompt", () => {
  it("includes the story fields and the narrow rules", () => {
    const prompt = storyScreenPrompt(story);
    expect(prompt).toContain(story.title);
    expect(prompt).toContain(story.summary);
    expect(prompt).toContain(story.description);
    expect(prompt).toMatch(/gambling/i);
    expect(prompt).toMatch(/politic/i);
    // Explicitly allowed so the screen stays narrow.
    expect(prompt).toMatch(/fictional/i);
    expect(prompt).toMatch(/alcohol|wine/i);
  });

  it("caps a very long summary", () => {
    const prompt = storyScreenPrompt({ title: "T", summary: "word ".repeat(2000) });
    expect(prompt.length).toBeLessThan(4000);
  });
});

describe("screenSourceStory", () => {
  beforeEach(() => {
    vi.mocked(generateContent).mockReset();
    clearStoryScreenCache();
  });

  it("returns an unsafe verdict with usage and remembers the id", async () => {
    vi.mocked(generateContent).mockResolvedValueOnce(
      aiReply('{"safe": false, "category": "crime", "reason": "real-world shooting and arrest"}'),
    );

    const result = await screenSourceStory(story);

    expect(result?.verdict).toEqual({ safe: false, category: "crime", reason: "real-world shooting and arrest" });
    expect(result?.cached).toBe(false);
    expect(result?.usage?.inputTokens).toBe(300);
    expect(result?.model).toBe("claude-sonnet-5-5");
    expect(isKnownUnsafeStory("item-1")).toBe(true);
  });

  it("returns a safe verdict and does not mark the id unsafe", async () => {
    vi.mocked(generateContent).mockResolvedValueOnce(aiReply('{"safe": true, "category": "none", "reason": "film review"}'));

    const result = await screenSourceStory({ ...story, id: "item-2", title: "Best thriller movies of 2026" });

    expect(result?.verdict.safe).toBe(true);
    expect(isKnownUnsafeStory("item-2")).toBe(false);
  });

  it("answers a repeated id from the cache without a second AI call", async () => {
    vi.mocked(generateContent).mockResolvedValueOnce(aiReply('{"safe": true, "category": "none", "reason": "ok"}'));

    await screenSourceStory({ ...story, id: "item-3" });
    const second = await screenSourceStory({ ...story, id: "item-3" });

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(second?.cached).toBe(true);
    expect(second?.usage).toBeUndefined();
  });

  it("does not cache stories without an id", async () => {
    vi.mocked(generateContent).mockResolvedValue(aiReply('{"safe": true, "category": "none", "reason": "ok"}'));

    await screenSourceStory({ title: "No id" });
    await screenSourceStory({ title: "No id" });

    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it("fails open (null) when every provider fails", async () => {
    vi.mocked(generateContent).mockRejectedValueOnce(new Error("All AI providers failed"));

    await expect(screenSourceStory(story)).resolves.toBeNull();
    expect(isKnownUnsafeStory("item-1")).toBe(false);
  });

  it("fails open (null) on an unreadable answer", async () => {
    vi.mocked(generateContent).mockResolvedValueOnce(aiReply("not json"));

    await expect(screenSourceStory(story)).resolves.toBeNull();
  });

  it("evicts the oldest ids beyond the cache limit", async () => {
    vi.mocked(generateContent).mockResolvedValue(aiReply('{"safe": false, "category": "crime", "reason": "x"}'));

    for (let i = 0; i <= STORY_SCREEN_CACHE_MAX; i++) {
      await screenSourceStory({ id: `id-${i}`, title: "T" });
    }

    expect(isKnownUnsafeStory("id-0")).toBe(false);
    expect(isKnownUnsafeStory(`id-${STORY_SCREEN_CACHE_MAX}`)).toBe(true);
  });
});
