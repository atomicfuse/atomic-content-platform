/**
 * Source-story brand-safety screen: one AI call decides, before an article is
 * written, whether an aggregator story's MAIN subject is clearly unsafe for
 * mainstream advertisers (GARM Brand Safety Floor + high-risk suitability).
 *
 * Deliberately narrow: it blocks topics (real-world crime, death, politics,
 * serious disease, drugs, gambling, adult…), never wording. Sensational
 * framing is handled by the writing rules in prompts/core.ts.
 *
 * Fails open: when the AI call fails or the answer is unreadable the caller
 * gets `null` and writes the article as before — production never stops
 * because of the screen.
 */

import { generateContent } from "./ai.js";
import type { TokenUsage } from "../costs/usage.js";

/** The screen's decision about one source story. */
export interface StoryVerdict {
  safe: boolean;
  /** Short category label, e.g. "crime", "politics"; "none" when safe. */
  category: string;
  /** One-line explanation for logs. */
  reason: string;
}

/** The parts of an aggregator item the screen reads. */
export interface ScreenableStory {
  id?: string;
  title: string;
  description?: string | null;
  summary?: string | null;
}

/** A verdict plus, when an AI call was made, what it cost. */
export interface StoryScreenResult {
  verdict: StoryVerdict;
  /** True when the verdict came from the in-memory cache (no AI call, no cost). */
  cached: boolean;
  model?: string;
  usage?: TokenUsage;
}

/** Most ids remembered; the oldest is forgotten first. */
export const STORY_SCREEN_CACHE_MAX = 5000;
const MAX_SUMMARY_CHARS = 1500;
const MAX_DESCRIPTION_CHARS = 400;

const verdictCache = new Map<string, StoryVerdict>();

const SYSTEM_PROMPT =
  "You are a brand-safety reviewer for an ad-supported content network. You decide whether a news or content story is clearly unsafe for mainstream advertisers, the way verification vendors (IAS, DoubleVerify) apply the GARM Brand Safety Floor and high-risk suitability tiers.";

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** The user prompt for one story (exported for tests). */
export function storyScreenPrompt(story: ScreenableStory): string {
  const lines = [`Title: ${clip(story.title, 300)}`];
  if (story.description) lines.push(`Description: ${clip(story.description, MAX_DESCRIPTION_CHARS)}`);
  if (story.summary) lines.push(`Summary: ${clip(story.summary, MAX_SUMMARY_CHARS)}`);

  return `${lines.join("\n")}

Is this story's MAIN subject one of these? Then it is unsafe:
- real-world crime, violence, arrests, trials, prison
- real-world death, killing, tragedy, accidents or disasters with casualties
- war, military conflict, terrorism, extremism
- politics: elections, partisan figures, government controversy, immigration, abortion, guns
- serious disease as the main subject: cancer, dementia, terminal illness, outbreaks
- suicide, self-harm, eating disorders
- illegal drugs or drug abuse
- gambling, betting, casinos
- sexual or adult content

It is SAFE when such a word only appears in passing, and always safe for: fictional plots (TV, film, games, books), sensational or dramatic wording on an otherwise safe subject, alcohol and wine, general health, fitness and wellness, entertainment and celebrity news, sports results, science, technology, business, travel, food, home and lifestyle.

Reply with ONLY JSON: {"safe": true|false, "category": "<one of: crime, death_tragedy, war_terrorism, politics, serious_disease, self_harm, drugs, gambling, adult, none>", "reason": "<at most 12 words>"}`;
}

/** Reads the screen's JSON answer; null when it is missing or malformed. */
export function parseStoryVerdict(text: string): StoryVerdict | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[0]) as Record<string, unknown>;
    if (typeof raw.safe !== "boolean") return null;
    return {
      safe: raw.safe,
      category: typeof raw.category === "string" && raw.category ? raw.category : "none",
      reason: typeof raw.reason === "string" ? raw.reason : "",
    };
  } catch {
    return null;
  }
}

function remember(id: string, verdict: StoryVerdict): void {
  verdictCache.delete(id);
  verdictCache.set(id, verdict);
  if (verdictCache.size > STORY_SCREEN_CACHE_MAX) {
    const oldest = verdictCache.keys().next().value;
    if (oldest !== undefined) verdictCache.delete(oldest);
  }
}

/** True when this aggregator item was already screened as unsafe in this process. */
export function isKnownUnsafeStory(id: string | undefined): boolean {
  if (!id) return false;
  return verdictCache.get(id)?.safe === false;
}

/** Forget every cached verdict (tests). */
export function clearStoryScreenCache(): void {
  verdictCache.clear();
}

/**
 * Screens one source story. Returns null (fail open) when the AI call fails or
 * the answer cannot be read; the caller then proceeds as if the story were safe.
 */
export async function screenSourceStory(story: ScreenableStory): Promise<StoryScreenResult | null> {
  const cached = story.id ? verdictCache.get(story.id) : undefined;
  if (cached) return { verdict: cached, cached: true };

  try {
    const result = await generateContent({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: storyScreenPrompt(story),
      maxTokens: 200,
    });
    const verdict = parseStoryVerdict(result.text);
    if (!verdict) {
      console.warn(`[story-screen] unreadable verdict for "${story.title}" — writing it anyway: ${result.text.slice(0, 80)}`);
      return null;
    }
    if (story.id) remember(story.id, verdict);
    return { verdict, cached: false, model: result.model, usage: result.usage };
  } catch (err) {
    console.warn(
      `[story-screen] screen failed for "${story.title}" — writing it anyway:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}
