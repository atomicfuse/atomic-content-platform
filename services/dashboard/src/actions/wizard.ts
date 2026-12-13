"use server";

import { stringify as stringifyYaml } from "yaml";
import { getDashboardIndex as readDashboardIndex } from "@/lib/db/dashboard-index";
import { getSiteConfig as readSiteConfigFromGit } from "@/lib/db/site-configs";
import {
  commitSiteFiles,
  updateSiteInIndex,
  createBranch,
  branchExists,
  readFileBase64,
} from "@/lib/github";
import { workerPreviewUrl } from "@/lib/constants";
import type { WizardFormData, TopicV2 } from "@/types/dashboard";
import { requestTopicsFromGemini, type TopicSuggestionContext } from "@/lib/topic-suggestions";
import { revalidatePath } from "next/cache";
import { removeBackground } from "@/lib/remove-background";
import { gridLogoSubject, isDarkColor } from "@/lib/logo-prompt";
import type { GridFields } from "@/types/grid";
import { MIN_LOGO_CONTRAST } from "@/lib/logo-contrast";
import { versionedAsset } from "@/lib/versioned-asset";
import { logoBackgroundFor } from "@/lib/logo-background";
import { uploadToR2 } from "@/lib/r2-upload";
import { updateDashboardIndexEntry } from "@/lib/db/dashboard-index";
import { requireRole } from "@/lib/access";
import { publishStagingToProductionCore } from "@/lib/publish-staging";
import { createSiteCore, type StagingResult } from "@/lib/site-create";
import type { ExtraHostnamesReport } from "@/lib/extra-hostnames";
import {
  attachCustomDomainCore,
  detachCustomDomainCore,
  getAvailableZonesCore,
  goLiveCore,
} from "@/lib/site-domain";
import {
  generateFavicon,
  generateFooterLogo,
  generateLogo,
  type LogoCues,
} from "@/lib/logo-generation";

/** Create site files in a staging branch and trigger sync-kv to seed
 *  CONFIG_KV_STAGING + R2 for the multi-tenant site-worker.
 *  The body lives in `createSiteCore` (lib/site-create.ts). */
export async function createSiteAndBuildStaging(
  formData: WizardFormData
): Promise<StagingResult> {
  await requireRole("editor");
  return createSiteCore(formData);
}

/**
 * Merge staging branch to main and update status to Ready.
 * The staging branch is KEPT (reset to main HEAD) so future edits
 * still go through the staging → preview → approve flow.
 * The body lives in `goLiveCore` (lib/site-domain.ts).
 */
export async function goLive(domain: string): Promise<void> {
  await requireRole("editor");
  await goLiveCore(domain);
}

/**
 * Publish staged edits to production for an already-live/ready site.
 * Merges staging → main, then resets staging branch to main HEAD.
 * The body lives in `publishStagingToProductionCore` (lib/publish-staging.ts)
 * for server callers with no browser session.
 */
export async function publishStagingToProduction(domain: string): Promise<void> {
  await requireRole("editor");
  await publishStagingToProductionCore(domain);
}

/**
 * Ensure a staging branch exists for a site.
 * If the branch was somehow lost, recreate it from main.
 * Returns the staging branch name.
 */
export async function ensureStagingBranch(domain: string): Promise<string> {
  await requireRole("editor");
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site) throw new Error(`Site ${domain} not found in dashboard index`);

  // If a branch is already recorded, keep it (or recreate from main if it
  // was deleted externally).
  if (site.staging_branch) {
    const exists = await branchExists(site.staging_branch);
    if (exists) return site.staging_branch;
    await createBranch(site.staging_branch, "main");
    return site.staging_branch;
  }

  // No branch recorded — branch from main using the domain as the slug.
  // Folder name = domain, NOT pages_project (CF may have renamed legacy
  // ones; not relevant post-migration).
  const stagingBranch = `staging/${domain}`;
  const exists = await branchExists(stagingBranch);
  if (!exists) await createBranch(stagingBranch, "main");

  await updateSiteInIndex(domain, {
    staging_branch: stagingBranch,
    preview_url: workerPreviewUrl(domain),
  });

  // Dual-write: mirror staging branch info to MongoDB (soft-fail)
  await updateDashboardIndexEntry(domain, {
    staging_branch: stagingBranch,
    preview_url: workerPreviewUrl(domain),
  });

  revalidatePath(`/sites/${domain}`);
  return stagingBranch;
}

/** Fetch Cloudflare zones not already used as another site's custom_domain,
 *  not blacklisted, and not hidden in Settings → Domains.
 *  The body lives in `getAvailableZonesCore` (lib/site-domain.ts). */
export async function getAvailableZones(): Promise<
  Array<{ domain: string; zoneId: string }>
> {
  await requireRole("viewer");
  return getAvailableZonesCore();
}

/** Attach a custom domain to a site. The body lives in
 *  `attachCustomDomainCore` (lib/site-domain.ts). */
export async function attachCustomDomain(
  domain: string,
  customDomain: string,
  zoneId: string,
): Promise<{ success: true; extras: ExtraHostnamesReport }> {
  await requireRole("editor");
  return attachCustomDomainCore(domain, customDomain, zoneId);
}

/** Detach a site's custom domain. The body lives in
 *  `detachCustomDomainCore` (lib/site-domain.ts). */
export async function detachCustomDomain(
  domain: string,
): Promise<{ success: true }> {
  await requireRole("editor");
  return detachCustomDomainCore(domain);
}

/** Save a staging preview URL for later reference. */
export async function saveStagingPreview(
  domain: string,
  url: string,
  label: string
): Promise<void> {
  await requireRole("editor");
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site) throw new Error(`Site ${domain} not found`);

  const previews = site.saved_previews ?? [];
  previews.push({ url, label, saved_at: new Date().toISOString() });

  await updateSiteInIndex(domain, { saved_previews: previews });

  // Dual-write: mirror to MongoDB (soft-fail) — the UI reads the index from
  // Mongo under USE_MONGO_READS.
  await updateDashboardIndexEntry(domain, { saved_previews: previews });

  revalidatePath(`/sites/${domain}`);
}

// ---------------------------------------------------------------------------
// Staging site editing
// ---------------------------------------------------------------------------

export interface StagingSiteConfig {
  siteName: string;
  siteTagline: string;
  author?: string;
  audiences?: string[];
  /** Content Aggregator audience type IDs. */
  audienceIds?: string[];
  tone: string;
  topics: string[];
  contentGuidelines: string;
  imageGuidelines: string;
  articlesPerDay: number;
  preferredDays: string[];
  themeBase: string;
  logoBase64: string | null;
  // Niche targeting fields
  /** Content Aggregator vertical ID. */
  verticalId?: string;
  /** Display name of the vertical. */
  vertical?: string;
  /** Content Aggregator category IDs. */
  categoryIds?: string[];
  /** Content Aggregator tag IDs. */
  tagIds?: string[];
  /** SEO keywords focus list. */
  seoKeywords?: string[];
  /** Content Aggregator bundle IDs subscribed by this site. */
  bundleIds?: string[];
  // Phase 1 config fields
  groups?: string[];
  tracking?: Record<string, unknown>;
  scripts?: Record<string, unknown>;
  scripts_vars?: Record<string, string>;
  ads_config?: Record<string, unknown>;
  quality_threshold?: number;
  quality_weights?: Record<string, number>;
  // Layout v2 theme fields
  theme_colors?: Record<string, string>;
  theme_fonts?: { heading: string; body: string };
  theme_logo_height?: number;
  /** `null` clears the field (auto-derive). `undefined` leaves it untouched. */
  theme_logo_height_footer?: number | null;
  /** Navigation menu item font size in pixels. */
  theme_menu_item_font_size?: number;
  layout?: Record<string, unknown>;
  /** Grid template switch → site.yaml theme.template ("modern" removes the key). */
  theme_template?: "modern" | "grid";
  /** Grid card look → site.yaml theme.card. */
  theme_card?: import("@/types/grid").GridCardFields;
  /** Grid feed settings → site.yaml grid (replaced wholesale). */
  grid?: import("@/types/grid").GridFields;
  /** Free-text site theme (per-topic model — drives AI proposals). */
  theme?: string;
  /** Per-topic filters list. When provided on save, the site config is
   *  rewritten to the new per-topic shape and legacy bundle_ids/category_ids/
   *  tag_ids are stripped. */
  topics_v2?: TopicV2[];
  /** Site authors (Content Agent tab Authors section). Validated and topic-split by the save route. */
  authors?: Array<{ id: string; topics: string[] }>;
  /** Author ids the user confirmed assigning although they're exclusive to other sites (D2). */
  confirmedExclusive?: string[];
  /** "Give every site an author": refuse (409 has-authors) if the site already has authors in git. */
  onlyIfNoAuthors?: boolean;
}

/** Read the current site config from the staging branch. */
export async function readStagingConfig(
  domain: string
): Promise<StagingSiteConfig | null> {
  await requireRole("viewer");
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site?.staging_branch) return null;

  const config = await readSiteConfigFromGit(domain, site.staging_branch);
  if (!config) return null;

  const brief = config.brief as Record<string, unknown> | undefined;
  const schedule = brief?.schedule as Record<string, unknown> | undefined;

  return {
    siteName: (config.site_name as string) ?? "",
    siteTagline: (config.site_tagline as string) ?? "",
    author: (config.author as string) ?? "",
    audiences: (brief?.audiences as string[] | undefined) ?? (brief?.audience ? [brief.audience as string] : []),
    tone: (brief?.tone as string) ?? "",
    topics: (brief?.topics as string[]) ?? [],
    contentGuidelines: Array.isArray(brief?.content_guidelines)
      ? (brief.content_guidelines as string[]).join("\n")
      : (brief?.content_guidelines as string) ?? "",
    imageGuidelines: Array.isArray(brief?.image_guidelines)
      ? (brief.image_guidelines as string[]).join("\n")
      : (brief?.image_guidelines as string) ?? "",
    // Dual-read: prefer articles_per_day; fall back to legacy articles_per_week.
    articlesPerDay:
      (schedule?.articles_per_day as number) ??
      (brief?.articles_per_day as number) ??
      (() => {
        const perWeek =
          (schedule?.articles_per_week as number | undefined) ??
          (brief?.articles_per_week as number | undefined) ??
          5;
        const days =
          (schedule?.preferred_days as string[] | undefined)?.length ??
          (brief?.preferred_days as string[] | undefined)?.length ??
          7;
        return Math.max(1, Math.ceil(perWeek / Math.max(1, days)));
      })(),
    preferredDays:
      (schedule?.preferred_days as string[]) ??
      (brief?.preferred_days as string[]) ??
      [],
    themeBase: ((config.theme as Record<string, unknown>)?.base as string) ?? "modern",
    logoBase64: (config.theme as Record<string, unknown>)?.logo
      ? await readFileBase64(`sites/${domain}/assets/logo.png`, site.staging_branch)
      : null,
  };
}

/** Update site.yaml on the staging branch and trigger a rebuild. */
export async function updateStagingSite(
  domain: string,
  updates: Partial<StagingSiteConfig>
): Promise<void> {
  await requireRole("editor");
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site?.staging_branch) throw new Error("No staging branch for this site");

  // Read existing config
  const existing = await readSiteConfigFromGit(domain, site.staging_branch);
  if (!existing) throw new Error("Could not read site config from staging branch");

  // Apply updates
  if (updates.siteName !== undefined) existing.site_name = updates.siteName;
  if (updates.siteTagline !== undefined) existing.site_tagline = updates.siteTagline || null;

  // Update brief
  const brief = (existing.brief ?? {}) as Record<string, unknown>;
  if (updates.audiences !== undefined) brief.audiences = updates.audiences;
  if (updates.audienceIds !== undefined) brief.audience_type_ids = updates.audienceIds;
  if (updates.tone !== undefined) brief.tone = updates.tone;
  if (updates.topics !== undefined) brief.topics = updates.topics;
  if (updates.contentGuidelines !== undefined) {
    brief.content_guidelines = updates.contentGuidelines
      ? updates.contentGuidelines.split("\n").filter(Boolean)
      : [];
  }
  if (updates.imageGuidelines !== undefined) {
    brief.image_guidelines = updates.imageGuidelines
      ? updates.imageGuidelines.split("\n").filter(Boolean)
      : [];
  }

  // Update schedule
  const schedule = (brief.schedule ?? {}) as Record<string, unknown>;
  if (updates.articlesPerDay !== undefined) {
    schedule.articles_per_day = updates.articlesPerDay;
    delete schedule.articles_per_week;
  }
  if (updates.preferredDays !== undefined) schedule.preferred_days = updates.preferredDays;
  brief.schedule = schedule;
  existing.brief = brief;

  // Update theme
  if (updates.themeBase !== undefined) {
    const theme = (existing.theme ?? {}) as Record<string, unknown>;
    theme.base = updates.themeBase;
    existing.theme = theme;
  }

  // Commit updated site.yaml
  const files: Array<{ path: string; content: string | Buffer }> = [
    {
      path: `sites/${domain}/site.yaml`,
      content: stringifyYaml(existing, { lineWidth: 0 }),
    },
  ];

  // The commit's push (sites/**) starts sync-kv on its own — no extra trigger commit.
  await commitSiteFiles(domain, files, "update site config", site.staging_branch);

  revalidatePath(`/sites/${domain}`);
}

interface LogoContext extends LogoCues {
  siteName: string;
  vertical: string;
  audience?: string;
  colors?: Record<string, string>;
  headerBg: string;
  footerBg?: string;
}

async function loadLogoContext(domain: string): Promise<LogoContext> {
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  const config = site?.staging_branch ? await readSiteConfigFromGit(domain, site.staging_branch) : null;
  const brief = config?.brief as Record<string, unknown> | undefined;
  const audiences = (brief?.audiences as string[] | undefined) ?? (brief?.audience ? [brief.audience as string] : []);
  const theme = config?.theme as Record<string, unknown> | undefined;
  const colors = theme?.colors as Record<string, string> | undefined;
  const isGrid = theme?.template === "grid";
  const { header, footer } = logoBackgroundFor(isGrid ? "grid" : "modern", colors);
  const grid = isGrid ? gridLogoSubject((config?.grid as GridFields | undefined)?.topics) : null;
  return {
    siteName: (config?.site_name as string) ?? domain,
    vertical: grid?.vertical ?? site?.vertical ?? "Other",
    audience: audiences.join(", ") || undefined,
    colors,
    headerBg: header,
    footerBg: footer,
    tagline: typeof config?.site_tagline === "string" ? config.site_tagline : null,
    topics: grid?.topics ?? (Array.isArray(brief?.topics) ? (brief.topics as unknown[]).filter((t): t is string => typeof t === "string") : []),
    tone: typeof brief?.tone === "string" ? brief.tone : null,
  };
}

/**
 * Generate a logo preview (base64 PNG, does NOT commit). One image call, so the request stays inside the
 * gateway's ~60 s. `lowContrast` tells the caller to ask once more with `retryForContrast` and keep the
 * clearer one; favicon + footer variant come from `generateLogoExtras` (see lib/logo-generation-flow.ts).
 */
export async function generateLogoPreview(
  domain: string,
  options: { retryForContrast?: boolean } = {},
): Promise<{ logo: string | null; model: string | null; contrast: number | null; lowContrast: boolean; footerNeeded: boolean }> {
  await requireRole("editor");
  if (!process.env.OPENAI_API_KEY && !process.env.GEMINI_API_KEY) throw new Error("No image model configured (OPENAI_API_KEY or GEMINI_API_KEY)");
  const ctx = await loadLogoContext(domain);
  const generated = await generateLogo(ctx.siteName, ctx.vertical, ctx.audience, ctx.headerBg, ctx.colors, {
    ...options,
    tagline: ctx.tagline,
    topics: ctx.topics,
    tone: ctx.tone,
  });
  const footerNeeded = !!ctx.footerBg && isDarkColor(ctx.headerBg) !== isDarkColor(ctx.footerBg);
  if (!generated) return { logo: null, model: null, contrast: null, lowContrast: false, footerNeeded };
  return {
    footerNeeded,
    logo: generated.png.toString("base64"),
    model: generated.model,
    contrast: generated.contrast,
    lowContrast: generated.contrast !== null && generated.contrast < MIN_LOGO_CONTRAST,
  };
}

/**
 * Favicon (simplified mark) and, when header and footer backgrounds invert (one dark, one light), a footer
 * variant — both image-to-image edits of the chosen logo, so the mascot stays the same. Run in parallel.
 */
export async function generateLogoExtras(
  domain: string,
  logoBase64: string,
  options: { generateFooterVariant?: boolean } = {},
): Promise<{ favicon: string | null; footerLogo: string | null }> {
  await requireRole("editor");
  const { generateFooterVariant = true } = options;
  const ctx = await loadLogoContext(domain);
  const logo = Buffer.from(logoBase64, "base64");
  const footerBg = ctx.footerBg;
  const wantFooter = generateFooterVariant && !!footerBg && isDarkColor(ctx.headerBg) !== isDarkColor(footerBg);
  const [footerBuf, faviconBuf] = await Promise.all([
    wantFooter && footerBg ? generateFooterLogo(logo, footerBg) : Promise.resolve(null),
    generateFavicon(logo),
  ]);
  return {
    favicon: faviconBuf?.toString("base64") ?? null,
    footerLogo: footerBuf?.toString("base64") ?? null,
  };
}

/**
 * Save all staging edits in a single commit.
 * Accepts optional config updates AND/OR a base64 logo to include.
 * Only triggers ONE build.
 */
export async function saveAllStagingEdits(
  domain: string,
  configUpdates: Partial<StagingSiteConfig> | null,
  logoBase64: string | null
): Promise<void> {
  await requireRole("editor");
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site?.staging_branch) throw new Error("No staging branch for this site");

  const existing = await readSiteConfigFromGit(domain, site.staging_branch);
  if (!existing) throw new Error("Could not read site config from staging branch");

  // Apply config updates if provided
  if (configUpdates) {
    if (configUpdates.siteName !== undefined) existing.site_name = configUpdates.siteName;
    if (configUpdates.siteTagline !== undefined) existing.site_tagline = configUpdates.siteTagline || null;

    const brief = (existing.brief ?? {}) as Record<string, unknown>;
    if (configUpdates.audiences !== undefined) brief.audiences = configUpdates.audiences;
    if (configUpdates.audienceIds !== undefined) brief.audience_type_ids = configUpdates.audienceIds;
    if (configUpdates.tone !== undefined) brief.tone = configUpdates.tone;
    if (configUpdates.topics !== undefined) brief.topics = configUpdates.topics;
    if (configUpdates.contentGuidelines !== undefined) {
      brief.content_guidelines = configUpdates.contentGuidelines
        ? configUpdates.contentGuidelines.split("\n").filter(Boolean)
        : [];
    }

    const schedule = (brief.schedule ?? {}) as Record<string, unknown>;
    if (configUpdates.articlesPerDay !== undefined) {
      schedule.articles_per_day = configUpdates.articlesPerDay;
      delete schedule.articles_per_week;
    }
    if (configUpdates.preferredDays !== undefined) schedule.preferred_days = configUpdates.preferredDays;
    brief.schedule = schedule;
    existing.brief = brief;

    if (configUpdates.themeBase !== undefined) {
      const theme = (existing.theme ?? {}) as Record<string, unknown>;
      theme.base = configUpdates.themeBase;
      existing.theme = theme;
    }
  }

  // Logo: processed first, then saved under a content-hashed name (the R2 bucket is shared with
  // production — a fixed name would make this staging edit live immediately).
  let processedLogo: Buffer | null = null;
  if (logoBase64) {
    const raw = Buffer.from(logoBase64, "base64");
    try {
      processedLogo = await removeBackground(raw);
    } catch (bgErr) {
      console.warn("[wizard] removeBackground failed, using original image:", bgErr);
      processedLogo = raw;
    }
  }
  const logoAsset = processedLogo ? versionedAsset(domain, "logo", processedLogo) : null;
  if (logoAsset) {
    const theme = (existing.theme ?? {}) as Record<string, unknown>;
    const faviconWasLogo = typeof theme.favicon !== "string" || theme.favicon === theme.logo;
    theme.logo = logoAsset.path;
    if (faviconWasLogo) theme.favicon = logoAsset.path; // keep a separately uploaded favicon
    existing.theme = theme;
  }

  // Build the file list — single commit for everything
  const files: Array<{ path: string; content: string | Buffer }> = [
    {
      path: `sites/${domain}/site.yaml`,
      content: stringifyYaml(existing, { lineWidth: 0 }),
    },
  ];

  if (logoAsset && processedLogo) {
    // R2-native: upload logo bytes to R2, never commit to git.
    await uploadToR2(logoAsset.key, processedLogo, "image/png");
  }

  const commitMsg = logoBase64 && configUpdates
    ? "update site config and logo"
    : logoBase64
      ? "update logo"
      : "update site config";

  // files now only ever contains site.yaml (logo went to R2). Skip the commit
  // entirely if there's nothing textual to write.
  if (files.length > 0) {
    await commitSiteFiles(domain, files, commitMsg, site.staging_branch); // starts sync-kv itself
  }
}

/** Upload a custom logo to the staging branch. Expects base64-encoded image data. */
export async function uploadStagingLogo(
  domain: string,
  base64Data: string
): Promise<void> {
  await requireRole("editor");
  const index = await readDashboardIndex();
  const site = index.sites.find((s) => s.domain === domain);
  if (!site?.staging_branch) throw new Error("No staging branch for this site");

  const raw = Buffer.from(base64Data, "base64");
  // EC-9: Use original image if removeBackground throws.
  let logoBuffer: Buffer;
  try {
    logoBuffer = await removeBackground(raw);
  } catch (bgErr) {
    console.warn("[wizard] removeBackground failed, using original image:", bgErr);
    logoBuffer = raw;
  }

  // R2-native, content-hashed name (shared bucket with production — never overwrite its file).
  const logoAsset = versionedAsset(domain, "logo", logoBuffer);
  await uploadToR2(logoAsset.key, logoBuffer, "image/png");

  // Read existing config to update theme references (committed to git).
  const config = await readSiteConfigFromGit(domain, site.staging_branch);

  if (config) {
    const theme = (config.theme ?? {}) as Record<string, unknown>;
    const faviconWasLogo = typeof theme.favicon !== "string" || theme.favicon === theme.logo;
    theme.logo = logoAsset.path;
    if (faviconWasLogo) theme.favicon = logoAsset.path;
    config.theme = theme;
    await commitSiteFiles(
      domain,
      [{ path: `sites/${domain}/site.yaml`, content: stringifyYaml(config, { lineWidth: 0 }) }],
      "upload custom logo",
      site.staging_branch,
    ); // starts sync-kv itself
  }

  revalidatePath(`/sites/${domain}`);
}

// ---------------------------------------------------------------------------
// Auto-suggest topics via Gemini
// ---------------------------------------------------------------------------

/**
 * Suggest 4 topics for a site from everything entered so far (Gemini Flash, lib/topic-suggestions.ts).
 * `avoid` = topics already suggested this session (+ the current ones): "Regenerate" must give new ones.
 * First suggestion with no AI answer → per-vertical defaults; a regenerate with no AI answer → [] so
 * the wizard can say so instead of showing the same defaults again.
 */
export async function suggestTopics(context: TopicSuggestionContext, avoid: string[] = []): Promise<string[]> {
  await requireRole("viewer");
  const geminiKey = process.env.GEMINI_API_KEY;
  const fallback = (): string[] => (avoid.length > 0 ? [] : getFallbackTopics(context.siteName, context.vertical, context.theme));
  if (!geminiKey) {
    console.warn("[wizard:suggestTopics] no GEMINI_API_KEY — using fallback");
    return fallback();
  }
  try {
    const topics = await requestTopicsFromGemini(context, avoid, geminiKey);
    if (topics) return topics;
  } catch (err) {
    console.warn("[wizard:suggestTopics] error:", err);
  }
  return fallback();
}

/**
 * Smart fallback topics — uses vertical-specific defaults
 * but also incorporates the site name for "Other" vertical.
 */
function getFallbackTopics(siteName: string, vertical: string, theme?: string): string[] {
  const topicMap: Record<string, string[]> = {
    Lifestyle: ["Health & Wellness", "Home & Living", "Personal Growth", "Style & Fashion"],
    Travel: ["Destination Guides", "Travel Tips", "Local Culture", "Adventure Activities"],
    Entertainment: ["Movie Reviews", "TV & Streaming", "Music Spotlight", "Celebrity Culture"],
    Animals: ["Pet Care & Health", "Animal Behavior", "Breed Guides", "Wildlife Stories"],
    Science: ["New Discoveries", "Space & Cosmos", "Health Science", "Environment & Climate"],
    "Food & Drink": ["Recipes & Cooking", "Restaurant Reviews", "Nutrition Tips", "Food Culture"],
    News: ["Current Events", "In-Depth Analysis", "Policy & Politics", "Local Stories"],
    Conspiracy: ["Unexplained Events", "Government Files", "Historical Mysteries", "Whistleblowers"],
  };

  if (topicMap[vertical]) return topicMap[vertical]!;

  // Match against theme + name keywords combined. Theme is the stronger signal
  // when present (the per-topic model's primary editorial input).
  const haystack = `${theme ?? ""} ${siteName}`.toLowerCase();

  // Theme-keyword routing first — broader coverage than name-only matching.
  if (/\balien|\bufo|\bconspirac|\bpyramid|\bunexplain|\bparanormal|\bsupernatur|\bmyster/.test(haystack)) {
    return ["Unexplained Events", "Ancient Mysteries", "Conspiracy Theories", "Strange Phenomena"];
  }
  if (/\bscience|\bspace|\bcosmos|\bphysics|\biolog|\bchemistry|\bresearch/.test(haystack)) {
    return ["New Discoveries", "Space & Cosmos", "Health Science", "Environment & Climate"];
  }
  if (/\btravel|\bdestination|\btourism|\bvacation/.test(haystack)) {
    return ["Destinations", "Travel Tips", "Local Culture", "Adventure Activities"];
  }
  if (/\bfood|\bwine|\beer|\bculinary|\brestaurant|\brecipe/.test(haystack)) {
    return ["Recipes & Cooking", "Restaurant Reviews", "Food Culture", "Drinks & Pairings"];
  }
  if (/\bpet|\bdog|\bcat|\banimal|\bwildlif/.test(haystack)) {
    return ["Pet Care & Health", "Animal Behavior", "Breed Guides", "Wildlife Stories"];
  }
  if (/\bmovie|\bfilm|\bcelebri|\bmusic|\bstream|\btv\b|\bentertain/.test(haystack)) {
    return ["Movie Reviews", "TV & Streaming", "Music Spotlight", "Celebrity Culture"];
  }
  if (/\bfunny|\bfail|\bviral|\bmeme|\bcompilation|\bblooper|\bprank/.test(haystack)) {
    return ["Funny Fails", "Viral Clips", "Compilations", "Pranks & Reactions"];
  }
  if (/\bvideo|\byoutube|\btiktok|\bshorts|\breels/.test(haystack)) {
    return ["Trending Clips", "Creator Spotlights", "Channel Picks", "Behind the Scenes"];
  }

  // Fall through to legacy site-name keyword routing
  const name = siteName.toLowerCase();
  if (name.includes("tech") || name.includes("digital") || name.includes("cyber")) {
    return ["Tech Reviews", "Industry News", "How-To Tutorials", "Future Trends"];
  }
  if (name.includes("sport") || name.includes("fitness") || name.includes("gym")) {
    return ["Training Guides", "Game Analysis", "Athlete Profiles", "Nutrition & Recovery"];
  }
  if (name.includes("finance") || name.includes("money") || name.includes("invest")) {
    return ["Market Analysis", "Personal Finance", "Investment Tips", "Economic Trends"];
  }
  if (name.includes("health") || name.includes("wellness") || name.includes("medical")) {
    return ["Health Tips", "Mental Wellness", "Nutrition Guide", "Medical Research"];
  }
  if (name.includes("game") || name.includes("gaming")) {
    return ["Game Reviews", "Gaming News", "Tips & Strategies", "Industry Updates"];
  }
  if (name.includes("art") || name.includes("design") || name.includes("creative")) {
    return ["Design Trends", "Artist Spotlights", "Tutorials", "Creative Tools"];
  }
  if (name.includes("auto") || name.includes("car") || name.includes("motor")) {
    return ["Car Reviews", "Maintenance Tips", "Industry News", "EV Technology"];
  }
  if (name.includes("education") || name.includes("learn") || name.includes("study")) {
    return ["Learning Tips", "Course Reviews", "Career Guidance", "Student Life"];
  }

  // True fallback — at least make them content-oriented
  return ["Expert Guides", "Latest News", "Tips & Advice", "In-Depth Reviews"];
}
