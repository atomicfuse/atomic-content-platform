/**
 * Content Generation Agent v2 — orchestrates the dual-model pipeline.
 *
 * Steps:
 * 1. Read site brief (local YAML or GitHub API)
 * 2. Fetch enriched items from Content Aggregator v2 API (paginated)
 * 3. Fetch settings for factual classification
 * 4. Deduplicate against already-processed source URLs + titles (paginate for more if needed)
 * 5. For each candidate (up to targetCount successes):
 *    a. Route: factual → Claude, general → OpenAI
 *    b. Generate article (cross-model fallback on failure)
 *    c. Image pipeline: generate image from article content (Gemini Flash)
 *    d. SEO metadata
 *    e. Quality scoring
 *    f. Build frontmatter + serialize to markdown
 * 6. Batch-write all articles in a single commit
 *
 * Paginates through aggregator results to find fresh (non-duplicate) items.
 */

import * as path from "node:path";
import * as fs from "node:fs/promises";
import matter from "gray-matter";
import { parseFrontmatter } from "../../lib/frontmatter.js";
import { parse as parseYaml } from "yaml";

// v2 pipeline modules
import { getContent, getSettings, resolveTopicTagIds } from "./api-client.js";
import { classifyContent } from "./router.js";
import { DEFAULT_CLAUDE_MODEL, DEFAULT_OPENAI_FALLBACK_MODEL } from "../../lib/models.js";
import { ClaudeGenerator } from "./generators/claude-generator.js";
import { OpenAIGenerator } from "./generators/openai-generator.js";
import { randomUUID } from "node:crypto";
import { generateSEOMetadata } from "./seo/metadata-generator.js";
import { generateSlug } from "./seo/slug-generator.js";
import { brandSafeSlug } from "../../lib/brand-safety.js";
import { defaultImagePath, siteDefaultImage } from "../../lib/site-default-image.js";
import type { ContentItem, AggregatorSettings, GeneratedArticle as V2GeneratedArticle } from "./types.js";
import type { Generator, GeneratorConfig } from "./generators/base-generator.js";

// Existing infrastructure
import { createOctokit } from "../../lib/github.js";
import { createBylineResolver, normalizeSiteAuthors, type BylineResolver } from "../../authors/bylines.js";
import { authorFileReader, siteAuthorsReader } from "../../authors/byline-reader.js";
import { readSiteBrief } from "../../lib/site-brief.js";
import type { PendingArticle } from "../../lib/writer.js";
import { scoreArticle, resolveStatus as resolveQualityStatus } from "../content-quality/scorer.js";
import { processWithConcurrency } from "../../lib/concurrency.js";
import { recordTextUsage } from "../../costs/recorder.js";
import { screenSourceStory, isKnownUnsafeStory } from "../../lib/story-screen.js";
import type { GenerationSource } from "../../stats/types.js";
import { selectTopicsRoundRobin, readTopicRotation, saveTopicRotation } from "../../stats/topic-rotation.js";
import type { AgentConfig } from "../../lib/config.js";
import type { ArticleFrontmatter, ArticleType, QualityScoreBreakdown, SiteBrief, SiteConfig, TopicV2 } from "../../types.js";
import { isReservedArticleSlug } from "../../lib/reserved-slugs.js";

// ---------------------------------------------------------------------------
// Body validation — rejects empty/garbage content before quality scoring
// ---------------------------------------------------------------------------

const BODY_PLACEHOLDER_PATTERNS = [
  /no article content was available/i,
  /system prompt artifact/i,
  /please provide the original article/i,
  /content for cleanup/i,
  /unable to generate.*article/i,
];

const MIN_BODY_WORDS = 50;

export function validateArticleBody(
  body: string,
): { valid: true } | { valid: false; reason: string } {
  const trimmed = body.trim();
  if (!trimmed) return { valid: false, reason: "empty body" };

  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  if (wordCount < MIN_BODY_WORDS) {
    return { valid: false, reason: `too short (${wordCount} words, minimum ${MIN_BODY_WORDS})` };
  }

  for (const pattern of BODY_PLACEHOLDER_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { valid: false, reason: "detected placeholder/failure content" };
    }
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Public interfaces (preserved for backward compat with index.ts)
// ---------------------------------------------------------------------------

export interface ContentGenerationParams {
  siteDomain: string;
  branch?: string;
  /** Override article count — for on-demand generation from dashboard. */
  count?: number;
  /** BullMQ job ID — passed to n8n for image callback tracking. */
  jobId?: string;
  /** Per-topic override: when set on a per-topic site, runs that single topic
   *  and bypasses the date-based eligibility check (`isTopicEligibleToday`).
   *  Ignored for legacy (non-per-topic) sites. */
  topicName?: string;
  /** When true on a per-topic site, skip the `isTopicEligibleToday` filter so
   *  manual on-demand triggers (dashboard "Generate" buttons) work any day.
   *  The scheduled cron sets this to false so it still respects preferred_days. */
  bypassSchedule?: boolean;
  /** Scheduler timezone — threaded to isTopicEligibleToday so the per-topic
   *  day check matches the site-level check. */
  timezone?: string;
  /** Pre-loaded brief data — avoids redundant GitHub read when passed from scheduler. */
  preloadedBrief?: {
    siteName: string;
    author?: string;
    authors?: Array<{ id: string; topics: string[] }>;
    group: string;
    brief: SiteBrief;
  };
  /** Origin of this generation run — threaded into cost recording. Reuses the
   *  same value the callers compute for the stats recorder. */
  source?: GenerationSource;
}

export interface ContentGenerationResult {
  status: "created" | "skipped" | "error";
  slug?: string;
  path?: string;
  reason?: string;
  message?: string;
  /** Quality score 0-100 from the quality agent. */
  qualityScore?: number;
  /** Whether the article was auto-published or flagged for review. */
  articleStatus?: "published" | "review";
  /** Which model generated the article. */
  generatedBy?: "claude" | "openai";
  /** @internal Pending file data — used for batch commit, stripped before API response. */
  _pendingArticle?: PendingArticle;
  /** @internal n8n image request data — used to fire background image generation. */
  _imageRequest?: {
    requestId: string;
    siteDomain: string;
    slug: string;
    articleTitle: string;
    articleDescription: string;
    articleSummary: string;
    vertical: string;
    sourceThumbnailUrl?: string;
    imageGuidelines: string | string[] | null;
  };
}

export interface BatchContentGenerationResult {
  siteDomain: string;
  /** How many the user requested */
  requested: number;
  /** How many items the aggregator API returned */
  totalSourced: number;
  /** How many were already on the site (duplicates) */
  duplicateCount: number;
  /** How many new items were available after dedup */
  availableNew: number;
  /** How many n8n image requests were triggered (0 if n8n not configured) */
  n8nImagesTriggered: number;
  /** Number of topics that passed the eligibility filter (per-topic sites only).
   *  Zero means no topics were eligible today — distinct from "aggregator returned 0". */
  eligibleTopicCount?: number;
  results: ContentGenerationResult[];
}

// Extended frontmatter with source tracking and quality fields
interface ArticleFrontmatterWithExtras extends ArticleFrontmatter {
  source_url?: string;
  source_item_id?: string;
  /** Original aggregator title (pre-rewrite) — cross-run title dedup key. */
  source_title?: string;
  generated_by?: string;
  quality_score?: number;
  score_breakdown?: QualityScoreBreakdown;
  quality_note?: string;
  reading_time?: number;
}

const VALID_ARTICLE_TYPES: ArticleType[] = ["listicle", "how-to", "review", "standard"];

// Max concurrent article generations
const MAX_CONCURRENCY = 3;

// ---------------------------------------------------------------------------
// Generators (singletons)
// ---------------------------------------------------------------------------

const claudeGenerator = new ClaudeGenerator();
const openaiGenerator = new OpenAIGenerator();

// ---------------------------------------------------------------------------
// Tag helpers
// ---------------------------------------------------------------------------

/**
 * Ensure at least one tag matches a site topic (for category page filtering).
 * If the generator's tags don't include a topic, find the best match and prepend it.
 */
export function ensureTopicTag(
  generatedTags: string[],
  topics: string[],
  articleTitle: string,
): string[] {
  if (topics.length === 0) return generatedTags;

  const tags = generatedTags.length > 0 ? [...generatedTags] : [];
  const lowerTopics = topics.map((t) => t.toLowerCase());

  const hasTopicTag = tags.some((tag) =>
    lowerTopics.includes(tag.toLowerCase()),
  );
  if (hasTopicTag) return tags;

  // Try exact substring match first (strong signal)
  const combined = [articleTitle, ...tags].join(" ").toLowerCase();
  const matchedTopic = topics.find((topic) =>
    combined.includes(topic.toLowerCase()),
  );
  if (matchedTopic) return [matchedTopic, ...tags];

  // Keyword scoring: pick the topic whose words appear most in title + tags.
  // This distributes articles across topics instead of always defaulting to
  // topics[0] (which heavily skews toward the first topic).
  let bestTopic = topics[0]!;
  let bestScore = 0; // Only override default if there's a positive match
  for (const topic of topics) {
    const words = topic.toLowerCase().split(/\s+/);
    if (words.length === 0) continue;
    const score = words.filter((w) => combined.includes(w)).length;
    if (score > bestScore) {
      bestScore = score;
      bestTopic = topic;
    }
  }

  return [bestTopic, ...tags];
}

// ---------------------------------------------------------------------------
// Deduplication — bulk load all existing source_urls + titles
// ---------------------------------------------------------------------------

/** Normalize a URL for dedup comparison. @internal Exported for testing. */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    const pathname = u.pathname.replace(/\/+$/, "").toLowerCase();
    return `${host}${pathname}`;
  } catch {
    return url.replace(/\/+$/, "").toLowerCase();
  }
}

/** Normalize a title for fuzzy dedup. @internal Exported for testing. */
export function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ExistingArticles {
  urls: Set<string>;
  titles: Set<string>;
  /** Aggregator item ids (`source_item_id`) — the stable cross-run dedup key. */
  ids: Set<string>;
}

// ---------------------------------------------------------------------------
// Dedup index — persisted alongside articles to avoid N GitHub API reads
// ---------------------------------------------------------------------------

const DEDUP_INDEX_FILENAME = "dedup-index.json";

interface DedupIndexData {
  /** v1: urls + titles only. v2: adds aggregator item ids. */
  version: 1 | 2;
  urls: string[];
  titles: string[];
  ids?: string[];
}

/** @internal Exported for testing. */
export function dedupIndexPath(siteDomain: string): string {
  return `sites/${siteDomain}/${DEDUP_INDEX_FILENAME}`;
}

/** @internal Exported for testing. */
export function serializeDedupIndex(existing: ExistingArticles): string {
  const data: DedupIndexData = {
    version: 2,
    urls: Array.from(existing.urls),
    titles: Array.from(existing.titles),
    ids: Array.from(existing.ids),
  };
  return JSON.stringify(data);
}

/** @internal Exported for testing. */
export function parseDedupIndex(raw: string): ExistingArticles | null {
  try {
    const data = JSON.parse(raw) as Partial<DedupIndexData>;
    // v1 (no ids) stays valid — existing indexes must not trigger full rescans.
    if (
      (data.version === 1 || data.version === 2) &&
      Array.isArray(data.urls) &&
      Array.isArray(data.titles)
    ) {
      return {
        urls: new Set(data.urls),
        titles: new Set(data.titles),
        ids: new Set(Array.isArray(data.ids) ? data.ids : []),
      };
    }
  } catch {
    // Invalid JSON
  }
  return null;
}

/**
 * Load existing articles' source URLs and titles for deduplication.
 *
 * Fast path: read `sites/<domain>/dedup-index.json` (1 API call).
 * Slow path: fall back to reading every article file individually (N calls).
 * The index is written/updated atomically with article batch commits.
 */
export async function getAllExistingArticles(
  config: AgentConfig,
  siteDomain: string,
  branch?: string,
): Promise<ExistingArticles> {
  const urls = new Set<string>();
  const titles = new Set<string>();
  const ids = new Set<string>();

  function extractFromFrontmatter(data: Record<string, unknown>): void {
    if (data.source_url) urls.add(normalizeUrl(data.source_url as string));
    if (data.title) titles.add(normalizeTitleKey(data.title as string));
    // Original aggregator title — the key incoming items are compared against
    // (frontmatter `title` is the LLM rewrite and never matches item.title).
    if (data.source_title) titles.add(normalizeTitleKey(data.source_title as string));
    if (data.source_item_id) ids.add(String(data.source_item_id));
  }

  if (config.localNetworkPath && !branch) {
    // Local mode — try dedup index first
    const indexPath = path.join(config.localNetworkPath, dedupIndexPath(siteDomain));
    try {
      const raw = await fs.readFile(indexPath, "utf-8");
      const parsed = parseDedupIndex(raw);
      if (parsed) {
        console.log(`[agent] Loaded dedup index (local): ${parsed.urls.size} URLs, ${parsed.titles.size} titles`);
        return parsed;
      }
    } catch {
      // No index — fall through to full scan
    }

    // Full scan (local)
    const articlesDir = path.join(config.localNetworkPath, "sites", siteDomain, "articles");
    let files: string[];
    try {
      files = await fs.readdir(articlesDir);
    } catch {
      return { urls, titles, ids };
    }

    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      try {
        const content = await fs.readFile(path.join(articlesDir, file), "utf-8");
        const { data } = parseFrontmatter(content);
        extractFromFrontmatter(data);
      } catch {
        // Skip unparseable files
      }
    }

    console.log(`[agent] Built dedup index from full scan (local): ${urls.size} URLs, ${titles.size} titles`);
    return { urls, titles, ids };
  }

  // GitHub mode — try dedup index first
  const { listFiles, readFile } = await import("../../lib/github.js");
  const octokit = createOctokit(config.github);

  try {
    const raw = await readFile(octokit, config.networkRepo, dedupIndexPath(siteDomain), branch);
    const parsed = parseDedupIndex(raw);
    if (parsed) {
      console.log(`[agent] Loaded dedup index: ${parsed.urls.size} URLs, ${parsed.titles.size} titles`);
      return parsed;
    }
  } catch {
    // No index — fall through to full scan
  }

  // Full scan (GitHub) — reads every article file individually
  const articlesPath = `sites/${siteDomain}/articles`;
  let files: string[];
  try {
    files = await listFiles(octokit, config.networkRepo, articlesPath, branch);
  } catch {
    return { urls, titles, ids };
  }

  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    try {
      const content = await readFile(
        octokit,
        config.networkRepo,
        `${articlesPath}/${file}`,
        branch,
      );
      const { data } = parseFrontmatter(content);
      extractFromFrontmatter(data);
    } catch {
      // Skip unparseable files
    }
  }

  console.log(`[agent] Built dedup index from full scan: ${urls.size} URLs, ${titles.size} titles (${files.length} files read)`);
  return { urls, titles, ids };
}

// ---------------------------------------------------------------------------
// Slug resolution
// ---------------------------------------------------------------------------

async function resolveUniqueSlug(
  config: AgentConfig,
  siteDomain: string,
  baseSlug: string,
  branch?: string,
): Promise<string> {
  let candidate = baseSlug;
  let counter = 2;

  while (isReservedArticleSlug(candidate) || await slugExists(config, siteDomain, candidate, branch)) {
    candidate = `${baseSlug}-${counter}`;
    counter++;
  }

  return candidate;
}

async function slugExists(
  config: AgentConfig,
  siteDomain: string,
  slug: string,
  branch?: string,
): Promise<boolean> {
  if (config.localNetworkPath && !branch) {
    const filePath = path.join(
      config.localNetworkPath,
      "sites",
      siteDomain,
      "articles",
      `${slug}.md`,
    );
    try {
      await fs.stat(filePath);
      return true;
    } catch {
      return false;
    }
  }

  const { readFile } = await import("../../lib/github.js");
  const octokit = createOctokit(config.github);
  try {
    await readFile(
      octokit,
      config.networkRepo,
      `sites/${siteDomain}/articles/${slug}.md`,
      branch,
    );
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Site brief reading
// ---------------------------------------------------------------------------

async function readLocalSiteBrief(localNetworkPath: string, siteDomain: string) {
  const yamlPath = path.join(localNetworkPath, "sites", siteDomain, "site.yaml");

  let raw: string;
  try {
    raw = await fs.readFile(yamlPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  if (!raw.trim()) return null;

  const siteConfig = parseYaml(raw) as SiteConfig;
  if (!siteConfig?.brief) {
    throw new Error(`Site ${siteDomain} has no content brief defined`);
  }

  // Promote legacy singular bundle_id into bundle_ids.
  // Sources, in order: brief.bundle_id, top-level config.bundle_id.
  // NOTE: identical shim exists in services/content-pipeline/src/lib/site-brief.ts — keep in sync.
  const topLevelBundleId = (siteConfig as Record<string, unknown>).bundle_id;
  if (!siteConfig.brief.bundle_ids || siteConfig.brief.bundle_ids.length === 0) {
    const legacy: string[] = [];
    if (siteConfig.brief.bundle_id) legacy.push(siteConfig.brief.bundle_id);
    if (typeof topLevelBundleId === "string" && topLevelBundleId && !legacy.includes(topLevelBundleId)) {
      legacy.push(topLevelBundleId);
    }
    if (legacy.length > 0) {
      siteConfig.brief.bundle_ids = legacy;
    }
  }

  return {
    domain: siteConfig.domain,
    siteName: siteConfig.site_name,
    author: siteConfig.author,
    authors: normalizeSiteAuthors(siteConfig.authors),
    group: siteConfig.group,
    brief: siteConfig.brief,
  };
}

async function getSiteBrief(
  config: AgentConfig,
  siteDomain: string,
  branch?: string,
  preloaded?: ContentGenerationParams["preloadedBrief"],
) {
  if (preloaded) {
    if (!preloaded.brief.vertical) {
      try {
        const vertical = await resolveVerticalFromIndex(config, siteDomain);
        if (vertical) {
          preloaded.brief.vertical = vertical;
          console.log(`[agent] Resolved vertical from dashboard index: ${vertical}`);
        }
      } catch {
        // Non-critical
      }
    }
    return preloaded;
  }

  let result;
  if (config.localNetworkPath && !branch) {
    const local = await readLocalSiteBrief(config.localNetworkPath, siteDomain);
    if (local) result = local;
  }

  if (!result) {
    const octokit = createOctokit(config.github);
    result = await readSiteBrief(octokit, config.networkRepo, siteDomain, branch);
  }

  if (!result.brief.vertical) {
    try {
      const vertical = await resolveVerticalFromIndex(config, siteDomain);
      if (vertical) {
        result.brief.vertical = vertical;
        console.log(`[agent] Resolved vertical from dashboard index: ${vertical}`);
      }
    } catch {
      // Non-critical
    }
  }

  return result;
}

async function resolveVerticalFromIndex(
  config: AgentConfig,
  siteDomain: string,
): Promise<SiteBrief["vertical"] | undefined> {
  const VALID_VERTICALS = new Set([
    "Tech", "Travel", "News", "Sport", "Lifestyle",
    "Entertainment", "Food & Drink", "Animals", "Science",
  ]);

  let raw: string;
  if (config.localNetworkPath) {
    try {
      raw = await fs.readFile(
        path.join(config.localNetworkPath, "dashboard-index.yaml"),
        "utf-8",
      );
    } catch {
      return undefined;
    }
  } else {
    const { readFile } = await import("../../lib/github.js");
    const octokit = createOctokit(config.github);
    raw = await readFile(octokit, config.networkRepo, "dashboard-index.yaml");
  }

  const index = parseYaml(raw) as { sites?: Array<{ domain: string; vertical?: string }> };
  const site = index.sites?.find((s) => s.domain === siteDomain);
  const vertical = site?.vertical;

  if (vertical && VALID_VERTICALS.has(vertical)) {
    return vertical as SiteBrief["vertical"];
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Single article processing (v2 pipeline)
// ---------------------------------------------------------------------------

async function processItem(
  item: ContentItem,
  settings: AggregatorSettings,
  config: AgentConfig,
  siteDomain: string,
  siteName: string,
  brief: SiteBrief,
  branch?: string,
  author?: string,
  topicsArray?: string[],
  opts: { source: GenerationSource; bylineFor?: BylineResolver } = { source: "dashboard" },
): Promise<ContentGenerationResult> {
  // Skip items without summary (unenriched leaked through)
  if (!item.summary || item.summary.length < 20) {
    console.warn(`[agent] Skipping item "${item.title}" — no/short summary`);
    return { status: "skipped", reason: "no summary" };
  }

  // Skip non-English items
  if (item.language && item.language.toUpperCase() !== "EN") {
    console.warn(`[agent] Skipping non-EN item "${item.title}" (${item.language})`);
    return { status: "skipped", reason: `non-English: ${item.language}` };
  }

  // Brand-safety screen: skip stories whose main subject is clearly unsafe for
  // advertisers (crime, death, politics, serious disease, gambling…). Null =
  // the screen failed, so the story is written as before (fail open).
  const screen = await screenSourceStory(item);
  if (screen?.usage) {
    void recordTextUsage({
      siteDomain,
      source: opts.source,
      model: screen.model ?? DEFAULT_CLAUDE_MODEL,
      inputTokens: screen.usage.inputTokens,
      outputTokens: screen.usage.outputTokens,
      estimated: screen.usage.estimated,
    });
  }
  if (screen && !screen.verdict.safe) {
    console.log(
      `[brand-safety] Skipping source story "${item.title}" — ${screen.verdict.category}: ${screen.verdict.reason}`,
    );
    return { status: "skipped", reason: `brand safety: ${screen.verdict.category} — ${screen.verdict.reason}` };
  }

  try {
    // Step 1: Classify — factual vs general picks the genre pack. Claude writes
    // both; OpenAI is the fallback (gpt-4o-mini ignored site personas).
    const decision = classifyContent(item, settings);
    console.log(`[agent] Classified "${item.title}" as ${decision.isFactual ? "factual" : "general"} (${decision.reason})`);

    // Step 2: Generate article with cross-model fallback
    const genConfig: GeneratorConfig = { siteName, brief, isFactual: decision.isFactual };
    let generated: V2GeneratedArticle;
    let actualGenerator: "claude" | "openai" = "claude";

    const primary: Generator = claudeGenerator;
    const fallback: Generator = openaiGenerator;

    try {
      generated = await primary.generate(item, genConfig);
    } catch (primaryErr) {
      const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      console.warn(`[agent] ${primary.name} failed for "${item.title}", falling back to ${fallback.name}: ${msg}`);
      try {
        generated = await fallback.generate(item, genConfig);
        actualGenerator = fallback.name as "claude" | "openai";
      } catch (fallbackErr) {
        const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        throw new Error(
          `Both generators failed for "${item.title}": ` +
          `${primary.name}: ${msg} | ${fallback.name}: ${fallbackMsg}`,
        );
      }
    }

    // Record text-generation cost for the generator that ACTUALLY ran (the
    // fallback path can flip Claude↔OpenAI). Fire-and-forget; failure-isolated.
    if (generated.usage) {
      const generatorModelId =
        generated.model ?? (actualGenerator === "claude" ? DEFAULT_CLAUDE_MODEL : DEFAULT_OPENAI_FALLBACK_MODEL);
      void recordTextUsage({
        siteDomain,
        source: opts.source,
        model: generatorModelId,
        inputTokens: generated.usage.inputTokens,
        outputTokens: generated.usage.outputTokens,
        estimated: generated.usage.estimated,
      });
    }

    // Step 2b: Validate generated body
    const bodyCheck = validateArticleBody(generated.body);
    if (!bodyCheck.valid) {
      console.warn(`[agent] Article body validation failed for "${item.title}": ${bodyCheck.reason}`);
      return { status: "error", message: `Body validation failed: ${bodyCheck.reason}` };
    }

    // Step 3: Generate slug (from SEO module, then deduplicate)
    // Brand-safe before uniqueness: advertisers block ads by keywords in the URL.
    const baseSlug = await brandSafeSlug(generated.slug || generateSlug(generated.title), generated.title);
    const slug = await resolveUniqueSlug(config, siteDomain, baseSlug, branch);

    // Step 4: Default image — real image generated async by n8n after commit. The default must
    // exist (it shows until the hero image arrives), so create it now if the site has none.
    await siteDefaultImage.ensure({ domain: siteDomain, siteName, vertical: brief.vertical, topics: brief.topics });
    const featuredImageUrl = defaultImagePath(siteDomain);

    // Step 5: SEO metadata
    const seo = generateSEOMetadata(generated, item, decision.isFactual, featuredImageUrl);

    // Step 6: Validate article type
    const articleType: ArticleType = VALID_ARTICLE_TYPES.includes(generated.type as ArticleType)
      ? (generated.type as ArticleType)
      : "standard";

    // Step 7: Ensure topic tag
    const tags = ensureTopicTag(
      generated.tags ?? [],
      brief.topics,
      generated.title,
    );

    // Step 8: Quality scoring
    let qualityScore: number | undefined;
    let scoreBreakdown: QualityScoreBreakdown | undefined;
    let qualityNote: string | undefined;
    let articleStatus: "published" | "review" = "published";

    try {
      console.log(`[agent] Scoring article: "${generated.title}"`);
      const qualityResult = await scoreArticle(
        {
          title: generated.title,
          description: generated.description,
          body: generated.body,
          tags,
          type: articleType,
        },
        siteName,
        brief,
        brief.quality_weights,
      );

      qualityScore = qualityResult.overallScore;
      scoreBreakdown = qualityResult.breakdown;
      qualityNote = qualityResult.note;
      articleStatus = resolveQualityStatus(qualityResult.overallScore, brief.quality_threshold);

      // Record quality-scoring cost (Claude). Fire-and-forget; failure-isolated.
      if (qualityResult.usage) {
        void recordTextUsage({
          siteDomain,
          source: opts.source,
          model: qualityResult.model ?? DEFAULT_CLAUDE_MODEL,
          inputTokens: qualityResult.usage.inputTokens,
          outputTokens: qualityResult.usage.outputTokens,
          estimated: qualityResult.usage.estimated,
        });
      }

      console.log(
        `[agent] Quality score: ${qualityScore}/100 → ${articleStatus}` +
        ` (threshold: ${brief.quality_threshold ?? 40})`,
      );
    } catch (scoreErr) {
      const errMsg = scoreErr instanceof Error ? scoreErr.message : String(scoreErr);
      console.warn(`[agent] Quality scoring failed, defaulting to review: ${errMsg}`);
      qualityNote = `Quality scoring failed: ${errMsg}`;
      qualityScore = 0;
      articleStatus = "review";
    }

    // Step 9: Build frontmatter
    // Full timestamp: a date alone leaves same-day articles in alphabetical order on the site and dashboard.
    const publishDate = new Date().toISOString();

    const byline = opts.bylineFor ? await opts.bylineFor(topicsArray?.[0]) : { name: author || "Editorial Team" };
    const frontmatter: ArticleFrontmatterWithExtras = {
      title: generated.title,
      description: seo.metaDescription,
      type: articleType,
      status: articleStatus,
      publishDate,
      author: byline.name,
      ...(byline.authorId ? { author_id: byline.authorId } : {}),
      tags,
      slug,
      reviewer_notes: articleStatus === "review" ? (qualityNote ?? "") : "",
      source_url: item.url,
      source_item_id: item.id,
      source_title: item.title,
      generated_by: actualGenerator,
      ...(featuredImageUrl ? { featuredImage: featuredImageUrl } : {}),
      ...(qualityScore !== undefined ? { quality_score: qualityScore } : {}),
      ...(scoreBreakdown ? { score_breakdown: scoreBreakdown } : {}),
      ...(qualityNote ? { quality_note: qualityNote } : {}),
      ...(seo.readingTime ? { reading_time: seo.readingTime } : {}),
    };

    // If the source item is a video, embed it after paragraph 1
    if (item.content_type === "video" && item.url) {
      frontmatter.videos = [
        {
          id: randomUUID(),
          url: item.url,
          position: "after-paragraph-1",
        },
      ];
      console.log(`[agent] Video content detected — embedding ${item.url} after paragraph 1`);
    }

    // Per-topic membership — set only when the per-topic path provides a list.
    // Legacy path never passes topicsArray, so this field is never written for
    // legacy sites (no behaviour change on the existing path).
    if (topicsArray && topicsArray.length > 0) {
      frontmatter.topics = topicsArray;
    }

    // Strip leading H1 from body — the title is in frontmatter and rendered
    // by the layout. Models sometimes include it despite prompt instructions.
    const cleanBody = generated.body.replace(/^\s*#\s+[^\n]+\n*/, "");

    const markdown = matter.stringify(cleanBody, frontmatter);
    const filePath = `sites/${siteDomain}/articles/${slug}.md`;

    return {
      status: "created",
      slug,
      path: filePath,
      qualityScore,
      articleStatus,
      generatedBy: actualGenerator,
      _pendingArticle: { siteDomain, slug, content: markdown },
      _imageRequest: {
        requestId: `img_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        siteDomain,
        slug,
        articleTitle: generated.title,
        articleDescription: generated.description,
        articleSummary: item.summary,
        // Style cue for image generation. On per-topic sites the article's
        // primary topic (topics[0]) is the most precise editorial label;
        // fall back to the source item's aggregator vertical for legacy
        // articles or when topics aren't set.
        vertical: (topicsArray && topicsArray.length > 0 ? topicsArray[0] : undefined)
          ?? item.vertical?.name
          ?? "General",
        sourceThumbnailUrl: item.thumbnail?.url,
        imageGuidelines: brief.image_guidelines ?? null,
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[agent] Failed to process item "${item.title}" (${siteDomain}):`, message);
    if (err instanceof Error && err.stack) {
      console.error(`[agent] Stack trace:`, err.stack);
    }
    return { status: "error", message };
  }
}

// ---------------------------------------------------------------------------
// Concurrency-limited processing — imported from ../../lib/concurrency.js
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Bundle fan-out helpers (module-level, exported for testing)
// ---------------------------------------------------------------------------

/** Dependencies injected into the bundle fan-out helpers. */
export interface FetchUnionDeps {
  targetCount: number;
  existing: ExistingArticles;
  bundleIds: (string | undefined)[];
  mergedCategoryIds: string[];
  language: string;
  /** Optional rotation seed for the bundle iteration order. Production omits
   *  this and the fan-out rotates by hour-of-day. Tests pass a fixed integer
   *  (e.g. 0) for deterministic ordering. */
  bundleOrderSeed?: number;
  /** `ids` is intentionally absent: pre-published items are indexed by url+title only.
   *  The union-level dedupe additionally tracks `item.id` to catch the same article
   *  appearing in multiple bundle queries. */
}

/** Pagination tunables for the fan-out fetch. Production uses defaults; tests
 *  may override `maxPages: 1` to avoid pagination loops. */
export interface FetchPagination {
  pageSize?: number;
  maxPages?: number;
}

/** Rotate an array left by `n` positions (mod len). Pure, no allocation past one slice. */
function rotateArray<T>(arr: readonly T[], n: number): T[] {
  if (arr.length === 0) return [];
  const offset = ((n % arr.length) + arr.length) % arr.length;
  return [...arr.slice(offset), ...arr.slice(0, offset)];
}

/**
 * Fetch new (non-duplicate) items for a single bundle from the aggregator,
 * paginating until `deps.targetCount` unique items are found or pages run out.
 *
 * @internal Exported for unit testing.
 */
export async function fetchNewItemsForBundle(
  bundleId: string | undefined,
  useTagIds: string[] | undefined,
  label: string,
  deps: FetchUnionDeps,
  pagination: FetchPagination = {},
): Promise<{ newItems: ContentItem[]; totalFetched: number; duplicateCount: number }> {
  const PAGE_SIZE = pagination.pageSize ?? 20;
  const MAX_PAGES = pagination.maxPages ?? 5;
  const newItems: ContentItem[] = [];
  let totalFetched = 0;
  let duplicateCount = 0;

  for (let page = 1; page <= MAX_PAGES; page++) {
    console.log(
      `[agent] [${label}] bundle=${bundleId ?? "(none)"} ` +
      `Fetching page ${page} (${PAGE_SIZE}) — target ${deps.targetCount}`,
    );

    // When a bundle is set, suppress site-level category/tag filters.
    // The aggregator AND's all dimensions; sending bundle + site categories
    // intersects them and wipes results when the bundle's rules don't overlap
    // the site's primary vertical (e.g. site=Travel, bundle=Food/Wine).
    // The bundle's own rules (set when the bundle was created) are the
    // intended filter — the site-level fields are only a fallback for the
    // no-bundle path.
    const response = await getContent({
      limit: PAGE_SIZE,
      page,
      language: deps.language,
      bundle_id: bundleId,
      category_ids: bundleId
        ? undefined
        : (deps.mergedCategoryIds.length > 0 ? deps.mergedCategoryIds : undefined),
      tag_ids: bundleId ? undefined : useTagIds,
    });

    const pageItems = response.items;
    totalFetched += pageItems.length;
    if (pageItems.length === 0) break;

    for (const item of pageItems) {
      if (isKnownUnsafeStory(item.id)) continue;
      if (deps.existing.ids.has(item.id)) { duplicateCount++; continue; }
      if (deps.existing.urls.has(normalizeUrl(item.url))) { duplicateCount++; continue; }
      if (deps.existing.titles.has(normalizeTitleKey(item.title))) { duplicateCount++; continue; }
      newItems.push(item);
    }

    const totalPages = response.total_pages ?? 1;
    if (newItems.length >= deps.targetCount || page >= totalPages) break;

    console.log(
      `[agent] [${label}] bundle=${bundleId ?? "(none)"} Page ${page}: ` +
      `found ${newItems.length} new so far (${duplicateCount} dupes), ` +
      `need ${deps.targetCount - newItems.length} more — fetching next page`,
    );
  }

  return { newItems, totalFetched, duplicateCount };
}

/**
 * Fan out over all bundles in `deps.bundleIds`, merge results, and dedupe
 * across the union by item id, normalized URL, and normalized title.
 *
 * Important: ALL bundles are queried regardless of `deps.targetCount`. The
 * previous early-stop ("break when targetCount reached") meant that when a
 * site had `articles_per_day=1` and N subscribed bundles, only bundle 1 was
 * ever queried — content rotation across bundles was impossible.
 *
 * After collecting items from every bundle, we **round-robin merge** them
 * (item 0 from each bundle, then item 1 from each, …) so coverage is balanced
 * across bundles even when targetCount is smaller than the bundle count.
 *
 * To rotate WHICH bundle wins the first slot across runs (e.g. with
 * targetCount=1 and 3 bundles, you want a different bundle on the front each
 * run), the bundle order is shuffled by a stable hour-of-day rotation. Over
 * a day the rotation visits every bundle position; over many runs each
 * bundle gets fair representation in the first slot.
 *
 * @internal Exported for unit testing.
 */
export async function fetchNewItemsUnion(
  useTagIds: string[] | undefined,
  label: string,
  deps: FetchUnionDeps,
  pagination: FetchPagination = {},
): Promise<{ newItems: ContentItem[]; totalFetched: number; duplicateCount: number }> {
  // Rotate bundle order by hour-of-day so the "first slot" wins fairly over
  // time when targetCount < bundleCount. Deterministic per hour for the same
  // run, which makes tests stable when overridden via deps.bundleOrderSeed.
  const rotation = deps.bundleOrderSeed ?? new Date().getUTCHours();
  const orderedBundles = rotateArray(deps.bundleIds, rotation);

  // Query EVERY bundle. No early-stop on the outer loop.
  const perBundleResults: ContentItem[][] = [];
  let totalFetched = 0;
  let duplicateCount = 0;
  for (const bid of orderedBundles) {
    const result = await fetchNewItemsForBundle(bid, useTagIds, label, deps, pagination);
    totalFetched += result.totalFetched;
    duplicateCount += result.duplicateCount;
    perBundleResults.push(result.newItems);
  }

  // Round-robin merge: item 0 from bundle 0, item 0 from bundle 1, …, item 1
  // from bundle 0, item 1 from bundle 1, … Stops once targetCount is reached.
  const merged: ContentItem[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const maxLen = perBundleResults.reduce((m, b) => Math.max(m, b.length), 0);
  outer: for (let i = 0; i < maxLen; i++) {
    for (let b = 0; b < perBundleResults.length; b++) {
      const item = perBundleResults[b]?.[i];
      if (!item) continue;
      const urlKey = normalizeUrl(item.url);
      const titleKey = normalizeTitleKey(item.title);
      if (seenIds.has(item.id) || seenUrls.has(urlKey) || seenTitles.has(titleKey)) {
        duplicateCount++;
        continue;
      }
      seenIds.add(item.id);
      seenUrls.add(urlKey);
      seenTitles.add(titleKey);
      merged.push(item);
      if (merged.length >= deps.targetCount) break outer;
    }
  }

  return { newItems: merged, totalFetched, duplicateCount };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Main entry point for the content generation agent (v2).
 *
 * Fetches enriched items from Content Aggregator v2, routes through
 * dual-model generation, and produces article packages.
 */
export async function runContentGeneration(
  params: ContentGenerationParams,
  config: AgentConfig,
): Promise<BatchContentGenerationResult> {
  const { siteDomain, branch, count, jobId } = params;
  const targetCount = count ?? 3;

  try {
    // Step 1: Read site brief (skip GitHub read if preloaded from scheduler)
    const { siteName, author: siteAuthor, authors: siteAuthors, brief } = await getSiteBrief(
      config, siteDomain, branch, params.preloadedBrief,
    );
    // Each article's author: the site author covering its topic, else the next in turn (legacy name if none).
    // The site's authors are read fresh: the brief can come from a cache filled before they were saved.
    const currentAuthors = (await siteAuthorsReader(config)(siteDomain, branch)) ?? siteAuthors ?? [];
    const bylineFor = createBylineResolver({ siteDomain, siteAuthors: currentAuthors, legacyAuthor: siteAuthor, readAuthorFile: authorFileReader(config, branch) });

    // Step 2: Load existing articles for deduplication
    const existing = await getAllExistingArticles(config, siteDomain, branch);

    // Step 3: Resolve tag IDs from topics if the brief doesn't have them. Legacy sites only: a per-topic site's
    // topics carry their own category/tag filters, and looking topic names up as tags would try to create them.
    const { isPerTopicSite: perTopicBrief } = await import("./per-topic-fetch.js");
    let tagIds = brief.tag_ids?.filter((id) => !!id && id.length > 0);
    if (!perTopicBrief(brief) && (!tagIds || tagIds.length === 0) && brief.topics.length > 0) {
      console.log(`[agent] No tag_ids in brief — resolving from topics: ${brief.topics.join(", ")}`);
      tagIds = await resolveTopicTagIds(brief.topics);
      tagIds = tagIds.filter((id) => !!id && id.length > 0);
      if (tagIds.length > 0) {
        console.log(`[agent] Resolved ${tagIds.length} tag ID(s): ${tagIds.join(", ")}`);
      }
    }

    // Per-topic dispatcher. When brief.topics_v2 is present, take the new path
    // and skip the legacy flat-bundle fan-out entirely. Legacy sites (no topics_v2)
    // continue through the existing fan-out below unchanged.
    {
      const { isPerTopicSite } = await import("./per-topic-fetch.js");
      if (isPerTopicSite(brief)) {
        return await runPerTopicGeneration({
          siteDomain,
          siteName,
          author: siteAuthor,
          bylineFor,
          brief,
          branch,
          count,
          jobId,
          config,
          existing,
          tagIds,
          topicName: params.topicName,
          bypassSchedule: params.bypassSchedule ?? false,
          timezone: params.timezone,
          source: params.source ?? "dashboard",
        });
      }
    }

    // Step 4: Fetch enriched items with pagination — skip past duplicates
    const settings = await getSettings();

    // Post-2026-04-29: vertical_id is now a tier-1 category ID — merge it
    // into category_ids for the aggregator query.
    const categoryIds = brief.category_ids ?? [];
    const mergedCategoryIds = brief.vertical_id
      ? [brief.vertical_id, ...categoryIds.filter((id) => id !== brief.vertical_id)]
      : categoryIds;

    // bundle_ids is the new multi-bundle model. We fan out per bundle and
    // dedupe across the union. An empty/missing bundle_ids array falls back
    // to a single category-only query (the no-bundle path).
    const bundleIds: (string | undefined)[] =
      brief.bundle_ids && brief.bundle_ids.length > 0
        ? brief.bundle_ids
        : [undefined];

    const fetchDeps: FetchUnionDeps = {
      targetCount,
      existing,
      bundleIds,
      mergedCategoryIds,
      language: brief.language ?? "EN",
    };

    // Narrow search: each bundle with tags applied.
    let { newItems, totalFetched, duplicateCount } = await fetchNewItemsUnion(tagIds, "narrow", fetchDeps);

    // Broader fallback: drop tags if narrow returned nothing usable.
    if (newItems.length === 0 && tagIds && tagIds.length > 0) {
      const reason = totalFetched === 0
        ? "returned 0 items"
        : `returned ${totalFetched} items but all ${duplicateCount} were duplicates`;
      console.log(
        `[agent] Narrow search ${reason} — falling back to broad (no tag filter)`,
      );
      const broad = await fetchNewItemsUnion(undefined, "broad", fetchDeps);
      newItems = broad.newItems;
      totalFetched += broad.totalFetched;
      duplicateCount += broad.duplicateCount;
    }

    if (totalFetched === 0) {
      return {
        siteDomain,
        requested: targetCount,
        totalSourced: 0,
        duplicateCount: 0,
        availableNew: 0,
        n8nImagesTriggered: 0,
        results: [{ status: "skipped", reason: "no items found from aggregator" }],
      };
    }

    if (newItems.length === 0) {
      return {
        siteDomain,
        requested: targetCount,
        totalSourced: totalFetched,
        duplicateCount,
        availableNew: 0,
        n8nImagesTriggered: 0,
        results: [{ status: "skipped", reason: "all items already processed" }],
      };
    }

    console.log(
      `[agent] Processing up to ${targetCount} articles for ${siteDomain}` +
      ` from pool of ${newItems.length}` +
      ` (fetched: ${totalFetched}, duplicates: ${duplicateCount})`,
    );

    // Step 5: Process items with concurrency limit, stop at targetCount successes
    const results = await processWithConcurrency(
      newItems,
      MAX_CONCURRENCY,
      targetCount,
      (item) => processItem(item, settings, config, siteDomain, siteName, brief, branch, siteAuthor, undefined, { source: params.source ?? "dashboard", bylineFor }),
      (result) => result.status === "created",
    );

    // Warn if buffer wasn't enough
    const createdCount = results.filter((r) => r.status === "created").length;
    if (createdCount < targetCount) {
      console.warn(
        `[agent] Only ${createdCount}/${targetCount} articles created from ${totalFetched} fetched items. ` +
        `Returning what we have.`,
      );
    }

    return {
      siteDomain,
      requested: targetCount,
      totalSourced: totalFetched,
      duplicateCount,
      availableNew: newItems.length,
      n8nImagesTriggered: 0,
      results,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[agent] Content generation failed for ${siteDomain}:`, message);
    return {
      siteDomain,
      requested: targetCount,
      totalSourced: 0,
      duplicateCount: 0,
      availableNew: 0,
      n8nImagesTriggered: 0,
      results: [{ status: "error", message }],
    };
  }
}

// ---------------------------------------------------------------------------
// Per-topic generation path
// ---------------------------------------------------------------------------

/** Per-topic generation path. Iterates brief.topics_v2, fetches per topic,
 *  computes cross-topic membership, writes articles with `topics: []` frontmatter. */
async function runPerTopicGeneration(args: {
  siteDomain: string;
  siteName: string;
  author?: string;
  /** Resolves each article's byline from the site's authors (set by runContentGeneration). */
  bylineFor?: BylineResolver;
  brief: SiteBrief;
  branch?: string;
  count?: number;
  jobId?: string;
  config: AgentConfig;
  existing: ExistingArticles;
  tagIds: string[] | undefined;
  /** When set, runs only this topic and bypasses date-based eligibility.
   *  Used by the dashboard "Generate" button on individual topic rows. */
  topicName?: string;
  /** When true, skip the date eligibility check for ALL topics. Used by the
   *  dashboard's general "Generate N Articles" button so users can fire it
   *  any day; the cron sets this to false so it still honors preferred_days. */
  bypassSchedule?: boolean;
  /** Scheduler timezone for day-of-week calculation. */
  timezone?: string;
  /** Origin of this run — threaded into per-item cost recording. */
  source?: GenerationSource;
}): Promise<BatchContentGenerationResult> {
  const { brief, siteDomain, config, existing } = args;
  const topics = brief.topics_v2 ?? [];

  const {
    isTopicEligibleToday,
    computePerRunTarget,
    manualPerTopicTarget,
    candidateLimit,
    resolveArticleTopics,
    describeZeroResultFetch,
  } = await import("./per-topic-fetch.js");

  const settings = await getSettings();

  // Decide which topics run this tick. If a specific topicName was passed in,
  // restrict to that one topic and bypass `isTopicEligibleToday` — that's a
  // manual on-demand trigger from the dashboard, the user wants it now
  // regardless of `preferred_days`.
  let eligibleTopics: TopicV2[];
  let isRoundRobin = false;
  let roundRobinNewNextIndex = 0;
  if (args.topicName) {
    const wantName = args.topicName.trim().toLowerCase();
    const target =
      topics.find((t) => t.name === args.topicName) ??
      topics.find((t) => t.name.trim().toLowerCase() === wantName);
    if (!target) {
      const available = topics.map((t) => t.name).join(", ");
      console.warn(
        `[agent] [per-topic] manual gen: topic "${args.topicName}" not found.` +
        ` Site ${siteDomain} has topics: [${available}]`,
      );
      return {
        siteDomain,
        requested: args.count ?? 1,
        totalSourced: 0,
        duplicateCount: 0,
        availableNew: 0,
        n8nImagesTriggered: 0,
        results: [{
          status: "skipped",
          reason: `topic "${args.topicName}" not found on this site (available: ${available || "none"})`,
        }],
      };
    }
    console.log(
      `[agent] [per-topic] manual gen for topic "${target.name}" on ${siteDomain}` +
      ` (count=${args.count ?? 1}, bypassing schedule)`,
    );
    eligibleTopics = [target];
  } else if (args.bypassSchedule) {
    // Manual dashboard trigger without a specific topic: run ALL topics
    // regardless of today's date.
    console.log(
      `[agent] [per-topic] manual gen (all topics) on ${siteDomain}` +
      ` — bypassing schedule, ${topics.length} topic(s)`,
    );
    eligibleTopics = topics;
  } else {
    // Scheduler path — round-robin topic selection
    isRoundRobin = true;
    const count = args.count ?? topics.length;
    const rotation = await readTopicRotation(siteDomain);
    const startIndex = rotation?.nextIndex ?? 0;
    const topicNames = topics.map((t) => t.name);
    const { selected, newNextIndex } = selectTopicsRoundRobin(topicNames, count, startIndex);
    roundRobinNewNextIndex = newNextIndex;

    // Map selected names back to TopicV2 objects (preserves rotation order)
    const topicByName = new Map(topics.map((t) => [t.name, t]));
    eligibleTopics = selected.map((name) => topicByName.get(name)!).filter(Boolean);

    console.log(
      `[agent] [per-topic] round-robin on ${siteDomain}: ` +
      `picked ${eligibleTopics.map((t) => t.name).join(", ")} ` +
      `(nextIndex was ${startIndex}, advancing to ${newNextIndex})`,
    );
  }

  // Aggregate counters for the batch result.
  let totalSourced = 0;
  let duplicateCount = 0;
  const allResults: ContentGenerationResult[] = [];

  // Per-run dedupe sets shared across topics so the same item doesn't go to
  // two topics' primary slots.
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();

  // Total-articles cap. When the caller specified `count` (manual dashboard
  // trigger), don't exceed it across all topics combined — otherwise
  // "Generate 1 Article" on a 4-topic site would produce 4. Cron passes no
  // `count` and gets the unbounded per-topic scheduled targets as before.
  let remainingTotal = args.count != null ? args.count : Infinity;

  for (const topic of eligibleTopics) {
    if (remainingTotal <= 0) break;
    // When the caller passed an explicit topicName, the user picked the count
    // (default 1). Otherwise fall back to the topic's scheduled per-run target.
    // Manual all-topics runs with a count split it evenly across topics —
    // per-topic schedules would otherwise cap "Generate 50" at 1 per topic.
    const scheduledPerRun = args.topicName
      ? Math.max(1, args.count ?? 1)
      : isRoundRobin
        ? 1  // Round-robin: 1 article per topic per turn
        : args.count != null
          ? manualPerTopicTarget(args.count, eligibleTopics.length)
          : computePerRunTarget(topic.schedule ?? { articles_per_week: 0, preferred_days: [] });
    // When schedule says 0 (e.g. articles_per_week=0) and we're in bypass mode,
    // still allow 1 article so the manual trigger isn't blocked by an unset
    // schedule.
    const baseTarget =
      scheduledPerRun === 0 && args.bypassSchedule ? 1 : scheduledPerRun;
    const perRunTarget = Math.min(baseTarget, remainingTotal);
    if (perRunTarget === 0) continue;
    // Fetch backups beyond the target so skipped/rejected items get replaced;
    // generation below stops once `perRunTarget` articles were created.
    const fetchLimit = candidateLimit(perRunTarget);

    // Fetch per the topic's source.
    const perTopicItems: ContentItem[] = [];
    let fetchedFromBundleId: string | undefined;
    // Count candidates the aggregator returned for THIS topic (across pages) so
    // a 0-result outcome can be diagnosed: empty filter vs. matched-but-all-dupes
    // vs. filter matched nothing in the aggregator.
    let topicSourcedCount = 0;

    const PAGE_SIZE = 20;
    const MAX_PAGES = 5;

    if (topic.source.type === "filter") {
      const source = topic.source;
      const fetchFilterPages = async (tagIds: string[] | undefined): Promise<void> => {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const response = await getContent({
            limit: PAGE_SIZE,
            page,
            language: brief.language ?? "EN",
            category_ids:
              source.category_ids.length > 0 ? source.category_ids : undefined,
            tag_ids: tagIds && tagIds.length > 0 ? tagIds : undefined,
          });
          totalSourced += response.items.length;
          topicSourcedCount += response.items.length;
          if (response.items.length === 0) break;
          for (const item of response.items) {
            // Already rejected by the brand-safety screen — never take a candidate slot again.
            if (isKnownUnsafeStory(item.id)) continue;
            if (existing.ids.has(item.id)) {
              duplicateCount++;
              continue;
            }
            if (existing.urls.has(normalizeUrl(item.url))) {
              duplicateCount++;
              continue;
            }
            if (existing.titles.has(normalizeTitleKey(item.title))) {
              duplicateCount++;
              continue;
            }
            if (
              seenIds.has(item.id) ||
              seenUrls.has(normalizeUrl(item.url)) ||
              seenTitles.has(normalizeTitleKey(item.title))
            ) {
              duplicateCount++;
              continue;
            }
            seenIds.add(item.id);
            seenUrls.add(normalizeUrl(item.url));
            seenTitles.add(normalizeTitleKey(item.title));
            perTopicItems.push(item);
            if (perTopicItems.length >= fetchLimit) break;
          }
          if (perTopicItems.length >= fetchLimit) break;
          if (page >= (response.total_pages ?? 1)) break;
        }
      };

      // Narrow search: the topic's categories AND tags. The aggregator ANDs
      // dimensions, so miscurated tag_ids (e.g. cross-vertical tags from
      // seed-time inference) can zero out an otherwise-valid category filter.
      await fetchFilterPages(source.tag_ids);

      // Broad fallback: drop the tag filter and retry with categories only —
      // mirrors the legacy path's narrow→broad fallback. Only when the topic
      // has categories to fall back on (tags alone dropping to nothing would
      // query the whole aggregator unfiltered).
      if (
        perTopicItems.length === 0 &&
        source.tag_ids.length > 0 &&
        source.category_ids.length > 0
      ) {
        console.log(
          `[agent] [per-topic] topic="${topic.name}" — narrow filter (categories AND tags) matched nothing new; retrying with categories only`,
        );
        await fetchFilterPages(undefined);
      }
    } else {
      // bundle source
      fetchedFromBundleId = topic.source.bundle_id;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const response = await getContent({
          limit: PAGE_SIZE,
          page,
          language: brief.language ?? "EN",
          bundle_id: topic.source.bundle_id,
        });
        totalSourced += response.items.length;
        topicSourcedCount += response.items.length;
        if (response.items.length === 0) break;
        for (const item of response.items) {
          // Already rejected by the brand-safety screen — never take a candidate slot again.
          if (isKnownUnsafeStory(item.id)) continue;
          if (existing.ids.has(item.id)) {
            duplicateCount++;
            continue;
          }
          if (existing.urls.has(normalizeUrl(item.url))) {
            duplicateCount++;
            continue;
          }
          if (existing.titles.has(normalizeTitleKey(item.title))) {
            duplicateCount++;
            continue;
          }
          if (
            seenIds.has(item.id) ||
            seenUrls.has(normalizeUrl(item.url)) ||
            seenTitles.has(normalizeTitleKey(item.title))
          ) {
            duplicateCount++;
            continue;
          }
          seenIds.add(item.id);
          seenUrls.add(normalizeUrl(item.url));
          seenTitles.add(normalizeTitleKey(item.title));
          perTopicItems.push(item);
          if (perTopicItems.length >= fetchLimit) break;
        }
        if (perTopicItems.length >= fetchLimit) break;
        if (page >= (response.total_pages ?? 1)) break;
      }
    }

    if (perTopicItems.length === 0) {
      const outcome = describeZeroResultFetch(topic, topicSourcedCount);
      if (outcome.kind === "empty-filter") {
        // Configuration problem (e.g. a re-propose that dropped categories),
        // NOT a content shortage — warn so it stands out.
        console.warn(`[agent] [per-topic] topic="${topic.name}" — EMPTY FILTER: ${outcome.reason}`);
      } else {
        console.log(
          `[agent] [per-topic] topic="${topic.name}" — no new items this run (${outcome.kind}; sourced ${topicSourcedCount})`,
        );
      }
      allResults.push({ status: "skipped", reason: outcome.reason });
      continue;
    }

    // Generate articles for each item; tag with cross-topic membership.
    // For manual "Generate for this topic" clicks (args.topicName set), we
    // scope tags to just the chosen topic so the article appears only under
    // it — cross-topic auto-tagging surprises users who explicitly picked
    // one topic. The scheduled cron path (no topicName) keeps cross-topic
    // membership as designed for efficient fan-out.
    let createdForTopic = 0;
    for (const item of perTopicItems) {
      if (createdForTopic >= perRunTarget) break;
      const topicNames = args.topicName
        ? [topic.name]
        : resolveArticleTopics(item, topic, topics, fetchedFromBundleId);
      const result = await processItem(
        item,
        settings,
        config,
        siteDomain,
        args.siteName,
        brief,
        args.branch,
        args.author,
        topicNames,
        { source: args.source ?? "dashboard", bylineFor: args.bylineFor },
      );
      allResults.push(result);
      if (result.status === "created") {
        createdForTopic++;
        remainingTotal--;
        if (remainingTotal <= 0) break;
      }
    }
  }

  const requestedCount =
    args.count ??
    eligibleTopics.reduce(
      (s, t) => s + computePerRunTarget(t.schedule ?? { articles_per_week: 0, preferred_days: [] }),
      0,
    );

  // Ensure the caller always gets at least one explicit result so the UI can
  // distinguish "ran but found nothing" from "didn't run at all".
  if (allResults.length === 0) {
    allResults.push({
      status: "skipped",
      reason: args.topicName
        ? `topic "${args.topicName}": no new items from aggregator`
        : eligibleTopics.length === 0
          ? "no topics configured on this site"
          : "no new items from aggregator for any eligible topic",
    });
  }

  // Persist round-robin rotation state (uses newNextIndex from the single read above)
  if (isRoundRobin && topics.length > 0) {
    await saveTopicRotation(siteDomain, {
      nextIndex: roundRobinNewNextIndex,
      lastServed: eligibleTopics.map((t) => t.name),
      updatedAt: new Date(),
    }).catch((err) => {
      console.error(`[agent] Failed to save topic rotation for ${siteDomain}:`, err);
    });
  }

  return {
    siteDomain,
    requested: requestedCount,
    totalSourced,
    duplicateCount,
    availableNew: allResults.length,
    n8nImagesTriggered: 0,
    eligibleTopicCount: eligibleTopics.length,
    results: allResults,
  };
}
