import { describe, it, expect, vi } from "vitest";
import {
  findPromptJargon,
  findRequestLeak,
  generateArticleWithChecks,
  parseGeneratedArticle,
} from "../agents/content-generation/generators/base-generator.js";

const USAGE = { inputTokens: 100, outputTokens: 50, estimated: false };

function articleJson(body: string, extra = ""): string {
  return `{"title":"T","slug":"t","description":"D","type":"standard","tags":["Celebrities"],"body":${JSON.stringify(body)}${extra}}`;
}

describe("parseGeneratedArticle repair", () => {
  it("accepts a trailing comma before the closing brace", () => {
    const raw = `{\n  "title": "T",\n  "slug": "t",\n  "description": "D",\n  "type": "standard",\n  "tags": ["A",],\n  "body": "Hello",\n}`;
    expect(parseGeneratedArticle(raw)).toMatchObject({ title: "T", tags: ["A"], body: "Hello" });
  });

  it("accepts raw newlines inside string values", () => {
    const raw = `{"title":"T","slug":"t","description":"D","type":"standard","tags":[],"body":"Line one\n\nLine two"}`;
    expect(parseGeneratedArticle(raw).body).toBe("Line one\n\nLine two");
  });

  it("still throws on output that is not JSON at all", () => {
    expect(() => parseGeneratedArticle("Sorry, I can't help with that.")).toThrow(/Failed to parse/);
  });
});

describe("findPromptJargon", () => {
  it.each([
    ["Per the brief, Apple Martin wore Chanel.", "the brief"],
    ["## The Peg: A Quiet Goodbye", "The Peg"],
    ["What our brief confirms is limited.", "our brief"],
  ])("flags %s", (body, hit) => {
    expect(findPromptJargon({ title: "T", description: "D", body })).toBe(hit);
  });

  it("ignores normal uses of the word", () => {
    expect(findPromptJargon({ title: "A brief history of Swift", description: "Briefly: yes", body: "She was brief." })).toBeNull();
  });
});

describe("findRequestLeak", () => {
  it.each([
    ["You asked for 24 car features invented by accident.", "You asked for"],
    ["I can't give you 24 honest ones.", "I can't give you"],
    ["I can give you three, and that's enough.", "I can give you"],
    ["Here is the list, as requested.", "as requested"],
    ["Based on your request, here are the picks.", "your request"],
  ])("flags %s", (body, hit) => {
    expect(findRequestLeak({ title: "T", description: "D", body })).toBe(hit);
  });

  it("flags a title that explains the shortened count", () => {
    expect(findRequestLeak({ title: "3 Car Features Born by Accident (and Why Not 24)", description: "D", body: "B" }))
      .toBe("Why Not 24");
  });

  it("ignores normal reader-facing writing", () => {
    expect(findRequestLeak({
      title: "3 Car Features Born by Accident",
      description: "You use them every day without knowing where they came from.",
      body: "If you ask a mechanic, they will tell you the windshield saves lives. Why not try it yourself?",
    })).toBeNull();
  });
});

describe("generateArticleWithChecks", () => {
  it("with checkRequestLeak, retries an article that talks to the requester", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ text: articleJson("You asked for 24. I can give you three."), usage: USAGE, model: "m" })
      .mockResolvedValueOnce({ text: articleJson("Three features changed driving."), usage: USAGE, model: "m" });
    const res = await generateArticleWithChecks(call, { checkRequestLeak: true });
    expect(res.body).toBe("Three features changed driving.");
    expect(call.mock.calls[1]![0]).toMatch(/never see the request/);
  });

  it("without checkRequestLeak, sourced articles are not retried for second-person phrasing", async () => {
    const call = vi.fn().mockResolvedValue({ text: articleJson("As requested by fans, the band returns."), usage: USAGE, model: "m" });
    await generateArticleWithChecks(call);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("returns the article when the request leak survives the retry (caller holds it for review)", async () => {
    const call = vi.fn().mockResolvedValue({ text: articleJson("You asked for 24."), usage: USAGE, model: "m" });
    const res = await generateArticleWithChecks(call, { checkRequestLeak: true });
    expect(call).toHaveBeenCalledTimes(2);
    expect(findRequestLeak(res)).toBe("You asked for");
  });

  it("returns the first clean article with its usage and model", async () => {
    const call = vi.fn().mockResolvedValue({ text: articleJson("Clean body"), usage: USAGE, model: "claude-sonnet-5-5" });
    const res = await generateArticleWithChecks(call);
    expect(res).toMatchObject({ body: "Clean body", model: "claude-sonnet-5-5", usage: USAGE });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("retries once when the output cannot be parsed, summing usage", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ text: "not json", usage: USAGE, model: "m" })
      .mockResolvedValueOnce({ text: articleJson("Second try"), usage: USAGE, model: "m" });
    const res = await generateArticleWithChecks(call);
    expect(res.body).toBe("Second try");
    expect(res.usage).toEqual({ inputTokens: 200, outputTokens: 100, estimated: false });
  });

  it("retries once when the article leaks prompt jargon and tells the model why", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({ text: articleJson("Per the brief, it happened."), usage: USAGE, model: "m" })
      .mockResolvedValueOnce({ text: articleJson("Per Cosmopolitan, it happened."), usage: USAGE, model: "m" });
    const res = await generateArticleWithChecks(call);
    expect(res.body).toBe("Per Cosmopolitan, it happened.");
    expect(call.mock.calls[1]![0]).toMatch(/the brief/);
  });

  it("sanitises jargon that survives the retry instead of dropping the article", async () => {
    const call = vi.fn().mockResolvedValue({ text: articleJson("Per the brief, it happened. The brief says more."), usage: USAGE, model: "m" });
    const res = await generateArticleWithChecks(call);
    expect(res.body).toBe("Per the report, it happened. The report says more.");
  });

  it("throws when both attempts are unparseable", async () => {
    const call = vi.fn().mockResolvedValue({ text: "nope", usage: USAGE, model: "m" });
    await expect(generateArticleWithChecks(call)).rejects.toThrow(/Failed to parse/);
    expect(call).toHaveBeenCalledTimes(2);
  });
});
