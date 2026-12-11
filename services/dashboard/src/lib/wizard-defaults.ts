/**
 * The wizard's blank form (moved out of `src/app/wizard/page.tsx` so server
 * code, e.g. MCP site creation, starts from the same defaults).
 *
 * `DEFAULT_WIZARD_FORM` is deep-frozen so no caller can change the shared
 * defaults through a nested object; take a mutable copy with
 * `defaultWizardForm()`.
 */
import type { WizardFormData } from "@/types/dashboard";

const DEFAULTS: WizardFormData = {
  domain: "",
  pagesProjectName: "",
  siteName: "",
  siteTagline: "",
  company: "",
  vertical: "",
  verticalId: "",
  groups: [],
  template: "modern",
  themePreset: "classic",
  themeColors: {
    primary: "#1a1a2e", accent: "#f4c542", background: "#ffffff", secondary: "#1a1a2e",
    text: "#1a1a2e", muted: "#6b7280", surface: "#f8f9fa", border: "#e5e7eb",
    footer_bg: "#1a1a2e", must_reads_bg: "#1a1a2e",
    hero_title: "#ffffff", must_reads_title: "#ffffff", article_hero_title: "#ffffff",
    feed_title: "#1a1a2e", feed_desc: "#1a1a2e", feed_date: "#6b7280",
    prose_heading: "#1a1a2e", prose_body: "#1a1a2e", category_header_text: "#ffffff",
  },
  themeLayout: {
    hero: { enabled: true, count: 4 },
    must_reads: { enabled: true, count: 5 },
    whats_new: { enabled: true, count: 4 },
    more_on: { enabled: true, page_size: 8 },
    sidebar_topics: { auto: true, explicit: [] },
    load_more: { page_size: 4 },
  },
  audiences: [],
  audienceIds: [],
  iabVerticalCode: "",
  theme: "",
  topics_v2: [],
  tone: "",
  topics: [],
  articlesPerDay: 1,
  preferredDays: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
  contentGuidelines: "",
  imageGuidelines: "",
  primaryColor: "#1a1a2e",
  accentColor: "#f4c542",
  fontHeading: "Inter",
  fontBody: "Inter",
  scriptsVars: {},
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export const DEFAULT_WIZARD_FORM: WizardFormData = deepFreeze(DEFAULTS);

/** A fresh, mutable copy of the wizard's blank form. */
export function defaultWizardForm(): WizardFormData {
  return structuredClone(DEFAULT_WIZARD_FORM);
}
