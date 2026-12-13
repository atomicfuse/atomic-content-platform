import { z } from "zod";
import { getAgentUrl } from "@/lib/grid-agent-url";
import { getAllCategories, getTopTags } from "@/lib/reference-data";
import { requestTopicsFromGemini, type TopicSuggestionContext } from "@/lib/topic-suggestions";
import { saveSiteConfigCore } from "@/lib/site-config-save";
import { updateSiteInIndex } from "@/lib/github";
import { updateDashboardIndexEntry } from "@/lib/db/dashboard-index";
import { WEEKDAYS, type Weekday } from "@/lib/site-create";
import { defineTool, UserError, type ToolRegistrar } from "../define-tool";
import { findSite } from "../site-id";
import { checkGroupIds, checkPreferredDays, resolveVertical } from "../site-options";
import { sleep, withDeadline } from "../timing";

// ---------------------------------------------------------------------------
// suggest_topics
// ---------------------------------------------------------------------------

/** The whole tool must answer inside TOOL_TIMEOUT_MS (40 s); stop retrying a little before. */
const SUGGEST_BUDGET_MS = 38_000;
const PROPOSE_TIMEOUT_MS = 20_000;
const PROPOSE_MAX_ATTEMPTS = 3; // first try + 2 retries
const RETRY_BACKOFF_MS = 500;
/** Don't start a request with less than this left. */
const MIN_ATTEMPT_MS = 1_000;

interface TopicFilter {
  category_ids: string[];
  tag_ids: string[];
}

interface SuggestedTopic {
  name: string;
  filter: TopicFilter | null;
  rationale?: string;
  note?: string;
}

interface ProposeInput {
  siteTheme: string;
  topicName: string;
  categories: Array<{ id: string; name: string; parent_id: string | null }>;
  tags: Array<{ id: string; name: string; usage_count?: number }>;
}

const AI_DOWN = "The AI topic service did not answer; try again in a minute.";
const TAXONOMY_DOWN = "The category list could not be loaded; try again in a minute.";

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** One topic's filter via the pipeline, retrying 5xx (and network errors) up to 2 times within the deadline. */
async function proposeFilterFor(url: string, input: ProposeInput, deadline: number): Promise<SuggestedTopic> {
  let lastProblem = "no answer";
  for (let attempt = 1; attempt <= PROPOSE_MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_ATTEMPT_MS) {
      lastProblem = "ran out of time";
      break;
    }
    try {
      const res = await fetch(`${url}/propose-filter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(Math.min(PROPOSE_TIMEOUT_MS, remaining)),
      });
      if (res.ok) {
        const data = (await res.json()) as { category_ids?: unknown; tag_ids?: unknown; rationale?: unknown };
        return {
          name: input.topicName,
          filter: { category_ids: stringArray(data.category_ids), tag_ids: stringArray(data.tag_ids) },
          ...(typeof data.rationale === "string" && data.rationale ? { rationale: data.rationale } : {}),
        };
      }
      lastProblem = `the pipeline answered ${res.status}`;
      if (res.status < 500) break; // a 4xx will not get better
    } catch (err) {
      lastProblem = err instanceof Error ? err.message : "request failed";
    }
    if (attempt < PROPOSE_MAX_ATTEMPTS) await sleep(RETRY_BACKOFF_MS * attempt);
  }
  return { name: input.topicName, filter: null, note: `No filter proposed (${lastProblem}); set one by hand or try again.` };
}

const suggestTopics = defineTool({
  name: "suggest_topics",
  description:
    "Suggest 4-5 topic names for a new site and propose a category and tag filter for each. A topic whose filter could not be proposed comes back with filter null and a note.",
  minRole: "editor",
  perMinute: 10,
  input: {
    site_name: z.string().min(1).describe("The site's name"),
    vertical: z.string().min(1).describe("The site's vertical (e.g. Pets)"),
    theme: z.string().optional().describe("Free-text editorial angle; the strongest signal"),
    tagline: z.string().optional(),
    audience: z.string().optional(),
    tone: z.string().optional(),
    count: z.union([z.literal(4), z.literal(5)]).optional().describe("How many topics (default 5)"),
    avoid: z.array(z.string()).optional().describe("Topic names not to repeat"),
  },
  async run(args) {
    const started = Date.now();
    const count = args.count ?? 5;
    const avoid = args.avoid ?? [];
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new UserError("Topic suggestions are not set up here (no AI key); add the topics by hand");

    const context: TopicSuggestionContext = {
      siteName: args.site_name,
      vertical: args.vertical,
      ...(args.theme ? { theme: args.theme } : {}),
      ...(args.tagline ? { siteTagline: args.tagline } : {}),
      ...(args.audience ? { audience: args.audience } : {}),
      ...(args.tone ? { tone: args.tone } : {}),
    };

    const deadline = started + SUGGEST_BUDGET_MS;
    let names: string[] | null;
    let categories: Awaited<ReturnType<typeof getAllCategories>>;
    let tags: Awaited<ReturnType<typeof getTopTags>>;
    try {
      [names, categories, tags] = await withDeadline(
        Promise.all([
          requestTopicsFromGemini(context, avoid, apiKey, fetch, count),
          getAllCategories(),
          getTopTags(300),
        ]),
        deadline - Date.now(),
      );
    } catch (err) {
      console.error("[mcp] suggest_topics: topic or taxonomy call failed", err);
      throw new UserError(AI_DOWN);
    }
    if (!names || names.length === 0) {
      throw new UserError("The AI did not return usable topics; try again or give a clearer theme");
    }
    if (categories.length === 0 || tags.length === 0) throw new UserError(TAXONOMY_DOWN);

    const siteTheme = args.theme?.trim() || `${args.site_name}, a ${args.vertical} site`;
    const url = getAgentUrl();
    const taxonomy = {
      categories: categories.map((c) => ({ id: c.id, name: c.name, parent_id: c.parent_id })),
      tags: tags.map((t) => ({ id: t.id, name: t.name, ...(t.usage_count !== undefined ? { usage_count: t.usage_count } : {}) })),
    };
    const topics = await Promise.all(
      names.slice(0, count).map((name) => proposeFilterFor(url, { siteTheme, topicName: name, ...taxonomy }, deadline)),
    );
    return { topics };
  },
});

// ---------------------------------------------------------------------------
// update_site
// ---------------------------------------------------------------------------

const GA4_RE = /^G-[A-Z0-9]{6,12}$/;

function checkEvenRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max || value % 2 !== 0) {
    throw new UserError(`${name} must be an even whole number from ${min} to ${max} (got ${value})`);
  }
}

/** A GA4 measurement id, or a UserError. Shared with launch_site. */
export function checkGa4(ga4: string): void {
  if (!GA4_RE.test(ga4)) throw new UserError("ga4 must look like G-ABC123XYZ9 (G- then 6 to 12 capitals or digits)");
}

export interface HeaderSizes {
  logo_height?: number | undefined;
  logo_height_footer?: number | undefined;
  menu_item_font_size?: number | undefined;
}

/** The Site Theme UI's ranges for the header sizes that are given. Shared with launch_site. */
export function checkHeaderSizes(h: HeaderSizes): void {
  if (h.logo_height !== undefined) checkEvenRange("logo_height", h.logo_height, 32, 96);
  if (h.logo_height_footer !== undefined) checkEvenRange("logo_height_footer", h.logo_height_footer, 24, 96);
  if (h.menu_item_font_size !== undefined) {
    const n = h.menu_item_font_size;
    if (!Number.isInteger(n) || n < 10 || n > 24) {
      throw new UserError(`menu_item_font_size must be a whole number from 10 to 24 (got ${n})`);
    }
  }
}

/** update_site's changes (everything but the site). */
export interface SiteChanges extends HeaderSizes {
  ga4?: string | undefined;
  groups?: string[] | undefined;
  vertical?: string | undefined;
  preferred_days?: Weekday[] | undefined;
  articles_per_day?: 1 | 2 | undefined;
}

/**
 * Check `changes` and save them to the site's staging config through
 * saveSiteConfigCore (the dashboard's own save). `groups` replaces the site's
 * groups. Returns the field names that changed. Shared with launch_site.
 */
export async function applySiteChanges(domain: string, changes: SiteChanges): Promise<{ updated: string[] }> {
  const updates: Record<string, unknown> = {};
  const updated: string[] = [];
  const set = (field: string, key: string, value: unknown): void => {
    updates[key] = value;
    updated.push(field);
  };

  if (changes.ga4 !== undefined) {
    checkGa4(changes.ga4);
    set("ga4", "tracking", { ga4: changes.ga4 });
  }
  checkHeaderSizes(changes);
  if (changes.logo_height !== undefined) set("logo_height", "theme_logo_height", changes.logo_height);
  if (changes.logo_height_footer !== undefined) {
    set("logo_height_footer", "theme_logo_height_footer", changes.logo_height_footer);
  }
  if (changes.menu_item_font_size !== undefined) {
    set("menu_item_font_size", "theme_menu_item_font_size", changes.menu_item_font_size);
  }
  if (changes.groups !== undefined) {
    await checkGroupIds(changes.groups);
    set("groups", "groups", changes.groups);
  }
  if (changes.vertical !== undefined) {
    const hit = await resolveVertical(changes.vertical);
    set("vertical", "vertical", hit.name);
    updates.verticalId = hit.id; // keeps brief.vertical_id in step with the name
  }
  if (changes.preferred_days !== undefined) {
    checkPreferredDays(changes.preferred_days);
    set("preferred_days", "preferredDays", changes.preferred_days);
  }
  if (changes.articles_per_day !== undefined) set("articles_per_day", "articlesPerDay", changes.articles_per_day);

  const result = await saveSiteConfigCore({
    domain,
    configUpdates: updates,
    logoBase64: null,
    faviconBase64: null,
  });
  if (result.status === "error") {
    // 400/409 messages are written for people; a 5xx carries a raw internal error.
    if (result.httpStatus >= 500) {
      console.error("[mcp] saving site settings failed:", domain, result.message);
      throw new UserError(`Saving ${domain}'s settings failed on the server; try again in a minute.`);
    }
    throw new UserError(result.message);
  }
  return { updated };
}

/** The company values update_site takes; "none" clears it (the dashboard's "No company"). */
export const COMPANY_CHOICES = ["ATL", "NGC", "none"] as const;
export type CompanyChoice = (typeof COMPANY_CHOICES)[number];

/**
 * Set a site's company in dashboard-index.yaml (Git, compare-and-swap) and
 * mirror it to MongoDB, like the dashboard's own company edit. "none" clears it.
 */
export async function setSiteCompany(domain: string, company: CompanyChoice): Promise<void> {
  const value = company === "none" ? null : company;
  await updateSiteInIndex(domain, { company: value });
  await updateDashboardIndexEntry(domain, { company: value });
}

const updateSite = defineTool({
  name: "update_site",
  description:
    "Change settings on a site: company (ATL, NGC or none), GA4 id, groups, vertical, publishing days and pace, logo heights and menu font size. Only the fields you pass change.",
  minRole: "editor",
  perMinute: 10,
  input: {
    site: z.string().min(1).describe("Site slug or domain"),
    company: z
      .enum(COMPANY_CHOICES)
      .optional()
      .describe('ATL, NGC, or "none" for no company. Set it only when the person asks for it.'),
    ga4: z.string().optional().describe("GA4 measurement id, like G-ABC123XYZ9"),
    groups: z.array(z.string()).optional().describe("Group ids; replaces the site's groups"),
    vertical: z.string().optional(),
    preferred_days: z.array(z.enum(WEEKDAYS)).optional().describe("1–2 different days to publish, full names"),
    articles_per_day: z.union([z.literal(1), z.literal(2)]).optional(),
    logo_height: z.number().optional().describe("32 to 96, even"),
    logo_height_footer: z.number().optional().describe("24 to 96, even"),
    menu_item_font_size: z.number().optional().describe("10 to 24"),
  },
  async run(args) {
    const { site: siteInput, company, ...changes } = args;
    const hasConfigChanges = Object.values(changes).some((v) => v !== undefined);
    if (!hasConfigChanges && company === undefined) throw new UserError("Nothing to update");
    const site = await findSite(siteInput);
    // The config save checks its fields first, so a bad value changes nothing.
    const { updated } = hasConfigChanges ? await applySiteChanges(site.domain, changes) : { updated: [] };
    if (company !== undefined) {
      await setSiteCompany(site.domain, company);
      updated.push("company");
    }
    return { updated };
  },
});

export const SETUP_TOOLS: readonly ToolRegistrar[] = [suggestTopics, updateSite];
