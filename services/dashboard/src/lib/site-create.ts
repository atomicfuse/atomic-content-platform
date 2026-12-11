/**
 * Session-free site creation (wizard → staging branch + dashboard index),
 * shared by the `createSiteAndBuildStaging` action in `src/actions/wizard.ts`
 * and by server callers with no browser session (MCP tools). Deliberately NOT
 * a `"use server"` file: every export of one becomes a public server action.
 * Callers check the role first.
 */
import { stringify as stringifyYaml } from "yaml";
import { safeRevalidatePath } from "@/lib/safe-revalidate";
import {
  getDashboardIndex as readDashboardIndex,
  upsertDashboardIndexEntry,
} from "@/lib/db/dashboard-index";
import { upsertSiteConfig } from "@/lib/db/site-configs";
import {
  commitSiteFiles,
  updateSiteInIndex,
  addSitesToIndex,
  createBranch,
  branchExists,
  triggerWorkflowViaPush,
} from "@/lib/github";
import { workerPreviewUrl } from "@/lib/constants";
import type { WizardFormData, DashboardSiteEntry } from "@/types/dashboard";
import { removeBackground } from "@/lib/remove-background";
import { extractFaviconFromLogo } from "@/lib/favicon-extractor";
import { generateAuthorName } from "@/lib/author-names";
import { gridLogoSubject } from "@/lib/logo-prompt";
import { logoBackgroundFor } from "@/lib/logo-background";
import { isReservedSiteId } from "@/lib/reserved-site-ids";
import { generateAndUploadDefaultSiteImage } from "@/lib/general-image";
import { uploadToR2 } from "@/lib/r2-upload";
import {
  buildWizardSiteSections,
  wizardDataForTemplate,
  wizardDisplayVertical,
} from "@/lib/wizard-site-sections";
import { generateLogo } from "@/lib/logo-generation";
import { defaultWizardForm } from "@/lib/wizard-defaults";

export interface StagingResult {
  stagingUrl: string;
  /** The network-repo folder name and dashboard-index `domain` for the new site. */
  siteFolder: string;
}

/** Create site files in a staging branch and trigger sync-kv to seed
 *  CONFIG_KV_STAGING + R2 for the multi-tenant site-worker.
 *  Session-free body of the `createSiteAndBuildStaging` action. */
export async function createSiteCore(
  formData: WizardFormData
): Promise<StagingResult> {
  // G5: a Grid site never generates articles — clear every content-agent
  // field (topics, tone, audiences, schedule, …) so nothing left over from
  // an earlier pass through the Modern steps reaches site.yaml, skill.md,
  // the logo prompt or the default-image vertical. Modern data passes
  // through unchanged (same object).
  const data = wizardDataForTemplate(formData);
  const projectName = data.pagesProjectName;
  if (isReservedSiteId(projectName)) {
    throw new Error(`"${projectName}" is reserved by the platform — choose a different slug.`);
  }

  // The site folder in the network repo uses the project name as identifier.
  // sync-kv.yml iterates sites/*/ on commits to staging/** and main, and
  // writes CONFIG_KV under `site:<folder-name>` so the worker middleware
  // can resolve the right config when the hostname matches.
  const siteFolder = projectName;

  // 0. Per-topic model — the wizard writes brief.topics_v2 directly.
  // No bundle is created from the wizard anymore; topics carry raw filters.
  // Display-only category label for the dashboard Sites grid and the brief:
  // explicit `data.vertical` → first topic_v2 name → first plain topic →
  // undefined. Organization/sort only; aggregator filtering lives in topics_v2.
  const displayVertical = wizardDisplayVertical(data);
  // brief / theme (+ grid for Grid sites) — see lib/wizard-site-sections.ts.
  const sections = buildWizardSiteSections(data);

  // 1. Build site.yaml content. `domain` is the site folder identifier
  // used by sync-kv.yml + middleware (CONFIG_KV key `site:<domain>`).
  const siteConfig = {
    domain: projectName,
    site_name: data.siteName,
    site_tagline: data.siteTagline || null,
    author: generateAuthorName(),
    groups: data.groups.length > 0 ? data.groups : [],
    active: true,
    iab_vertical_code: data.iabVerticalCode || undefined,
    scripts_vars: Object.keys(data.scriptsVars).length > 0 ? data.scriptsVars : undefined,
    brief: sections.brief,
    theme: sections.theme,
    layout: data.themeLayout,
    // Grid only: top-level feed settings (omitted entirely for Modern).
    ...(sections.grid ? { grid: sections.grid } : {}),
  };

  // 2. Build skill.md content
  const skillContent = `# Content Agent Instructions for ${data.siteName}

## Target Audiences
${data.audiences.join(", ") || "General"}

## Tone
${data.tone}

## Topics
${data.topics.map((t) => `- ${t}`).join("\n")}

## Content Guidelines
${data.contentGuidelines || "Follow standard editorial guidelines."}

## Schedule
- ${data.articlesPerDay} article(s) per day
- Preferred days: ${data.preferredDays.join(", ")}
`;

  // 3. Use uploaded logo or generate with Gemini
  let logoBuffer: Buffer | null = null;
  let faviconBuffer: Buffer | null = null;

  if (data.logoBase64) {
    // Clean up uploaded logos: remove background + trim whitespace so the
    // logo fills its bounding box instead of being a tiny mark in a sea of white.
    try {
      logoBuffer = await removeBackground(Buffer.from(data.logoBase64, "base64"));
    } catch {
      logoBuffer = Buffer.from(data.logoBase64, "base64");
    }
  } else {
    if (process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) {
      try {
        const { header: headerBg } = logoBackgroundFor(data.template, data.themeColors);
        const grid = data.template === "grid" ? gridLogoSubject(data.grid?.topics) : null;
        const generated = await generateLogo(
          data.siteName,
          grid?.vertical ?? data.vertical,
          data.audiences.join(", ") || undefined,
          headerBg,
          data.themeColors,
          { tagline: data.siteTagline, topics: grid?.topics ?? data.topics, tone: data.tone },
        );
        // One logo call only: site creation runs in a single request under the gateway's ~60 s limit.
        // The favicon is cropped from the logo below; "Generate with AI" on the site makes a full one.
        logoBuffer = generated?.png ?? null;
      } catch (err) {
        console.warn("[wizard] Logo generation failed, continuing without:", err);
      }
    }
  }

  if (data.faviconBase64) {
    faviconBuffer = Buffer.from(data.faviconBase64, "base64");
  } else if (logoBuffer) {
    // Auto-extract a square icon favicon from the landscape logo so the
    // browser tab shows a recognizable icon rather than the full logo+text
    // shrunk to 16x16.
    try {
      faviconBuffer = await extractFaviconFromLogo(logoBuffer);
    } catch (err) {
      console.warn("[wizard] Favicon extraction failed, falling back to logo:", err);
      faviconBuffer = logoBuffer;
    }
  }

  // 4. Prepare files — all under sites/{projectName}/
  const files: Array<{ path: string; content: string | Buffer }> = [
    {
      path: `sites/${siteFolder}/site.yaml`,
      content: stringifyYaml(siteConfig, { lineWidth: 0 }),
    },
    {
      path: `sites/${siteFolder}/skill.md`,
      content: skillContent,
    },
    {
      path: `sites/${siteFolder}/assets/.gitkeep`,
      content: "",
    },
    {
      path: `sites/${siteFolder}/articles/.gitkeep`,
      content: "",
    },
  ];

  // Logos/favicons are R2-native: upload bytes directly to R2 (binary-safe),
  // never commit them to git. The Worker serves them at
  // /<siteId>/assets/<file> straight from R2. theme.* config refs still point
  // at /assets/<file> (seed-kv rewrites them to the per-site R2 path).
  if (logoBuffer) {
    await uploadToR2(`${siteFolder}/assets/logo.png`, logoBuffer, "image/png");
    siteConfig.theme.logo = "/assets/logo.png";
    // Default favicon to logo unless a separate favicon was uploaded
    if (!faviconBuffer) {
      siteConfig.theme.favicon = "/assets/logo.png";
    }
  }

  // Add separate footer logo if uploaded (light/dark variant for footer)
  if (data.footerLogoBase64) {
    let footerLogoBuffer: Buffer;
    try {
      footerLogoBuffer = await removeBackground(Buffer.from(data.footerLogoBase64, "base64"));
    } catch {
      footerLogoBuffer = Buffer.from(data.footerLogoBase64, "base64");
    }
    await uploadToR2(`${siteFolder}/assets/logo-footer.png`, footerLogoBuffer, "image/png");
    siteConfig.theme.footer_logo = "/assets/logo-footer.png";
  }

  // Add separate favicon if uploaded
  if (faviconBuffer) {
    await uploadToR2(`${siteFolder}/assets/favicon.png`, faviconBuffer, "image/png");
    siteConfig.theme.favicon = "/assets/favicon.png";
  }

  // 5. Compute the staging URL up-front. The site folder = projectName.
  const previewUrl = workerPreviewUrl(siteFolder);

  // Re-serialize site.yaml so any theme.logo / theme.favicon mutations
  // applied above (after the initial files[] build) make it into the commit.
  files[0] = {
    path: `sites/${siteFolder}/site.yaml`,
    content: stringifyYaml(siteConfig, { lineWidth: 0 }),
  };

  // 6. Create staging branch in git, branched from main.
  const stagingBranch = `staging/${projectName}`;

  // EC-6: Pre-check — if the branch already exists AND the dashboard-index
  // has this slug in a completed state, another site owns it.
  const branchAlreadyExists = await branchExists(stagingBranch);
  if (branchAlreadyExists) {
    const preIndex = await readDashboardIndex({ fresh: true });
    const clash = preIndex.sites.find((s) => s.domain === siteFolder);
    if (clash && clash.status !== "Staging") {
      throw new Error(
        `A site with slug "${projectName}" already exists (status: ${clash.status}). Choose a different slug.`,
      );
    }
    // Otherwise it's a partial failure retry — proceed (EC-1).
  }

  // EC-1: Idempotent branch creation — catch 422 "Reference already exists"
  // so a retry after partial failure doesn't crash.
  try {
    await createBranch(stagingBranch);
  } catch (e: unknown) {
    const status = (e as { status?: number }).status;
    if (status !== 422) throw e;
    // Branch already exists — commitSiteFiles will overwrite it.
  }

  // 7. Commit site files to the staging branch via the Git Data API.
  await commitSiteFiles(siteFolder, files, "create site", stagingBranch);

  // 7b. Generate default site image and upload to R2 (non-blocking).
  // Failure here is non-fatal — the site creates fine without it.
  const verticalName = data.vertical || data.topics[0] || "general";
  const imageResult = await generateAndUploadDefaultSiteImage(
    projectName,
    data.siteName,
    verticalName,
  );
  if (!imageResult.success) {
    console.warn(`[wizard] Default site image generation failed: ${imageResult.reason}`);
  }

  // 8. Make sure sync-kv runs for the brand-new site. The commit above already
  // fires it; this explicit trigger is a deliberate safety net on the one-time
  // creation path (the preview poll depends on it). Elsewhere, don't add one
  // after a commit — see triggerWorkflowViaPush.
  // (workflow_dispatch would be cleaner but the token lacks actions:write.)
  //
  // EC-3: Retry once after a 2s delay if the trigger push fails (network
  // timeout, auth glitch). If still failing, log and continue — the preview
  // poll will time out with a helpful message.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await triggerWorkflowViaPush(stagingBranch, siteFolder);
      break;
    } catch (triggerErr) {
      if (attempt === 0) {
        console.warn("[wizard] CI trigger attempt 1 failed, retrying in 2s:", triggerErr);
        await new Promise((r) => setTimeout(r, 2000));
      } else {
        console.error("[wizard] CI trigger failed after 2 attempts:", triggerErr);
        // Non-fatal: sync-kv will run on the next push to the branch.
      }
    }
  }

  // 9. Create / update dashboard-index entry. Pages-related fields are
  // null post-migration (kept on the type for backwards compat).
  const now = new Date().toISOString();
  const siteEntry: DashboardSiteEntry = {
    domain: siteFolder,
    company: data.company || null,
    vertical: displayVertical ?? "",
    status: "Staging",
    site_id: `${Date.now().toString().slice(-10)}${Math.floor(Math.random() * 1000).toString().padStart(3, "0")}`,
    exclusivity: null,
    ob_epid: null,
    ga_info: null,
    cf_apo: false,
    fixed_ad: false,
    last_updated: now,
    created_at: now,
    pages_project: null,
    pages_subdomain: null,
    zone_id: null,
    staging_branch: stagingBranch,
    preview_url: previewUrl,
    saved_previews: null,
    custom_domain: null,
  };

  // EC-4: Retry index update once on failure. If still failing, surface a
  // specific message so the user knows files are deployed but the index
  // needs manual attention.
  let wasExistingEntry = false;
  for (let indexAttempt = 0; indexAttempt < 2; indexAttempt++) {
    try {
      const index = await readDashboardIndex({ fresh: true });
      const existing = index.sites.find((s) => s.domain === siteFolder);
      if (existing) {
        wasExistingEntry = true;
        await updateSiteInIndex(siteFolder, {
          status: "Staging",
          company: data.company || null,
          vertical: displayVertical,
          staging_branch: stagingBranch,
          preview_url: previewUrl,
        });
      } else {
        await addSitesToIndex([siteEntry]);
      }
      break;
    } catch (indexErr) {
      if (indexAttempt === 0) {
        console.warn("[wizard] Index update attempt 1 failed, retrying:", indexErr);
        await new Promise((r) => setTimeout(r, 1000));
      } else {
        throw new Error(
          "Site files deployed but dashboard index update failed. " +
          "The site will appear after a manual index update or retry.",
        );
      }
    }
  }

  // Resume guard: the MCP `create_site` job (lib/mcp/tools/create.ts) does NOT
  // infer "done" from an index entry. An index entry doesn't prove every
  // earlier write landed (the Mongo upserts below are soft-fail, and with
  // USE_MONGO_READS=false the Git index write comes before them). A resumed
  // job skips this core only when its own slug claim carries the created-marker
  // (`markCreated`), which it records after this function returns.
  //
  // Dual-write: mirror site config + dashboard index entry to MongoDB (soft-fail).
  // On a wizard re-run of an existing site, mirror ONLY the fields the git
  // path updated — upserting the freshly-built siteEntry would clobber
  // preserved fields in Mongo (custom_domain, site_id, created_at, …).
  await upsertSiteConfig(siteFolder, siteConfig as unknown as Record<string, unknown>);
  if (wasExistingEntry) {
    await upsertDashboardIndexEntry(siteFolder, {
      status: "Staging",
      company: data.company || null,
      vertical: displayVertical ?? "",
      staging_branch: stagingBranch,
      preview_url: previewUrl,
      last_updated: now,
    });
  } else {
    await upsertDashboardIndexEntry(siteFolder, siteEntry as unknown as Record<string, unknown>);
  }

  safeRevalidatePath("/");

  // 10. Return result
  return { stagingUrl: previewUrl, siteFolder };
}

// ---------------------------------------------------------------------------
// MCP input → wizard form
// ---------------------------------------------------------------------------

export const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** The days random preferred days are drawn from. */
const WORKDAYS: readonly Weekday[] = WEEKDAYS.slice(0, 5);

/** Header logo height for a site name of up to this many characters; longer names get the smaller one. */
export const LONG_SITE_NAME_CHARS = 18;
export const HEADER_SIZES = {
  logoHeight: 62,
  logoHeightLongName: 56,
  logoHeightFooter: 76,
  menuItemFontSize: 15,
} as const;

/** The team's header sizes for a site name (the long-name logo height past LONG_SITE_NAME_CHARS). */
export function defaultHeaderSizes(siteName: string): {
  logo_height: number;
  logo_height_footer: number;
  menu_item_font_size: number;
} {
  return {
    logo_height:
      siteName.trim().length > LONG_SITE_NAME_CHARS ? HEADER_SIZES.logoHeightLongName : HEADER_SIZES.logoHeight,
    logo_height_footer: HEADER_SIZES.logoHeightFooter,
    menu_item_font_size: HEADER_SIZES.menuItemFontSize,
  };
}

export interface CreateSiteTopicInput {
  name: string;
  /** Content Aggregator filter for the topic; null = no filter yet (empty filter written). */
  filter: { category_ids: string[]; tag_ids: string[] } | null;
}

/** What a server caller (the MCP `create_site` tool) gives to create a site. */
export interface CreateSiteInput {
  slug: string;
  domain?: string;
  site_name: string;
  tagline?: string;
  /** Vertical display name (the canonical name from the Content Aggregator). */
  vertical: string;
  /** Content Aggregator vertical id for `vertical`, as the wizard UI sets it. */
  vertical_id?: string;
  topics: CreateSiteTopicInput[];
  theme?: string;
  audience?: string;
  tone?: string;
  preferred_days?: Weekday[];
  articles_per_day?: 1 | 2;
  company?: "ATL" | "NGC";
  groups?: string[];
}

/** `count` different weekdays (Mon–Fri) chosen with `rng`, in week order. */
export function randomWeekdays(count: number, rng: () => number = Math.random): Weekday[] {
  const pool = [...WORKDAYS];
  const picked: Weekday[] = [];
  while (picked.length < count && pool.length > 0) {
    const i = Math.min(pool.length - 1, Math.floor(rng() * pool.length));
    picked.push(pool.splice(i, 1)[0]!);
  }
  return WORKDAYS.filter((d) => picked.includes(d));
}

/**
 * The wizard form for a site created without the wizard UI: the wizard's
 * defaults plus the given input and the team's site defaults (1 article a day,
 * 2 random weekdays unless given, header sizes 62/56 · 76 · 15).
 */
export function buildWizardForm(input: CreateSiteInput, rng: () => number = Math.random): WizardFormData {
  const form = defaultWizardForm();
  const siteName = input.site_name.trim();
  form.pagesProjectName = input.slug;
  form.siteName = siteName;
  form.vertical = input.vertical;
  if (input.vertical_id !== undefined) form.verticalId = input.vertical_id;
  form.topics = input.topics.map((t) => t.name);
  form.topics_v2 = input.topics.map((t) => ({
    name: t.name,
    source: {
      type: "filter" as const,
      category_ids: [...(t.filter?.category_ids ?? [])],
      tag_ids: [...(t.filter?.tag_ids ?? [])],
    },
  }));
  form.preferredDays = input.preferred_days ? [...input.preferred_days] : randomWeekdays(2, rng);
  form.articlesPerDay = input.articles_per_day ?? 1;
  const header = defaultHeaderSizes(siteName);
  form.logoHeight = header.logo_height;
  form.logoHeightFooter = header.logo_height_footer;
  form.menuItemFontSize = header.menu_item_font_size;
  if (input.domain !== undefined) form.domain = input.domain;
  if (input.tagline !== undefined) form.siteTagline = input.tagline;
  if (input.theme !== undefined) form.theme = input.theme;
  if (input.audience !== undefined) form.audiences = [input.audience];
  if (input.tone !== undefined) form.tone = input.tone;
  if (input.company !== undefined) form.company = input.company;
  if (input.groups !== undefined) form.groups = [...input.groups];
  return form;
}
