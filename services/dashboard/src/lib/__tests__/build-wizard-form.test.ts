import { describe, it, expect } from "vitest";
import { buildWizardForm, randomWeekdays, type CreateSiteInput } from "../site-create";
import { DEFAULT_WIZARD_FORM } from "../wizard-defaults";

const FILTER = (n: number): { category_ids: string[]; tag_ids: string[] } => ({
  category_ids: [`cat-${n}`],
  tag_ids: [`tag-${n}`],
});

function input(overrides: Partial<CreateSiteInput> = {}): CreateSiteInput {
  return {
    slug: "wagnotes",
    site_name: "Wag Notes",
    vertical: "Pets",
    topics: [
      { name: "Dog Care", filter: FILTER(1) },
      { name: "Cat Care", filter: FILTER(2) },
      { name: "Pet Food", filter: FILTER(3) },
      { name: "Training", filter: FILTER(4) },
      { name: "Adoption", filter: FILTER(5) },
    ],
    ...overrides,
  };
}

/** Deterministic rng: a fixed sequence of values in [0, 1). */
function seeded(values: number[]): () => number {
  let i = 0;
  return (): number => {
    const v = values[i % values.length]!;
    i += 1;
    return v;
  };
}

const WEEKDAYS_MON_FRI = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

describe("buildWizardForm", () => {
  it("maps 5 topics to topics_v2 with their filters, and topics to the names", () => {
    const form = buildWizardForm(input({ preferred_days: ["Monday"] }));
    expect(form.pagesProjectName).toBe("wagnotes");
    expect(form.topics).toEqual(["Dog Care", "Cat Care", "Pet Food", "Training", "Adoption"]);
    expect(form.topics_v2).toHaveLength(5);
    expect(form.topics_v2[0]).toEqual({
      name: "Dog Care",
      source: { type: "filter", category_ids: ["cat-1"], tag_ids: ["tag-1"] },
    });
    expect(form.topics_v2[4]).toEqual({
      name: "Adoption",
      source: { type: "filter", category_ids: ["cat-5"], tag_ids: ["tag-5"] },
    });
  });

  it("gives a topic without a filter an empty filter source", () => {
    const topics = input().topics.map((t, i) => (i === 2 ? { name: t.name, filter: null } : t));
    const form = buildWizardForm(input({ topics, preferred_days: ["Monday"] }));
    expect(form.topics_v2[2]).toEqual({
      name: "Pet Food",
      source: { type: "filter", category_ids: [], tag_ids: [] },
    });
  });

  it("without preferred_days picks exactly 2 distinct weekdays (Mon–Fri) from the rng", () => {
    const form = buildWizardForm(input(), seeded([0.95, 0.1, 0.5]));
    expect(form.preferredDays).toHaveLength(2);
    expect(new Set(form.preferredDays).size).toBe(2);
    for (const d of form.preferredDays) expect(WEEKDAYS_MON_FRI).toContain(d);
    // Same seed, same days.
    expect(buildWizardForm(input(), seeded([0.95, 0.1, 0.5])).preferredDays).toEqual(form.preferredDays);
  });

  it("randomWeekdays never repeats a day, even when the rng does", () => {
    for (const seq of [[0], [0.99], [0.2, 0.2, 0.2, 0.7]]) {
      const days = randomWeekdays(2, seeded(seq));
      expect(days).toHaveLength(2);
      expect(new Set(days).size).toBe(2);
      for (const d of days) expect(WEEKDAYS_MON_FRI).toContain(d);
    }
  });

  it("keeps given preferred_days", () => {
    expect(buildWizardForm(input({ preferred_days: ["Thursday", "Sunday"] })).preferredDays).toEqual([
      "Thursday",
      "Sunday",
    ]);
  });

  it("articles_per_day defaults to 1, and a given value is kept", () => {
    expect(buildWizardForm(input()).articlesPerDay).toBe(1);
    expect(buildWizardForm(input({ articles_per_day: 2 })).articlesPerDay).toBe(2);
  });

  it("sets the header sizes: logo 62, footer 76, menu font 15", () => {
    const form = buildWizardForm(input({ site_name: "Wag Notes" }));
    expect(form.logoHeight).toBe(62);
    expect(form.logoHeightFooter).toBe(76);
    expect(form.menuItemFontSize).toBe(15);
  });

  it("uses logo height 56 for a site name longer than 18 characters", () => {
    expect(buildWizardForm(input({ site_name: "123456789012345678" })).logoHeight).toBe(62); // 18
    expect(buildWizardForm(input({ site_name: "1234567890123456789" })).logoHeight).toBe(56); // 19
    expect(buildWizardForm(input({ site_name: "The Weekend Gardener Hub" })).logoHeightFooter).toBe(76);
  });

  it("maps the optional fields", () => {
    const form = buildWizardForm(
      input({
        domain: "wagnotes.com",
        vertical_id: "v-pets",
        tagline: "Happy pets",
        theme: "Practical pet care",
        audience: "Pet owners",
        tone: "Friendly",
        company: "NGC",
        groups: ["taboola", "ngc"],
      }),
    );
    expect(form).toMatchObject({
      domain: "wagnotes.com",
      siteName: "Wag Notes",
      siteTagline: "Happy pets",
      vertical: "Pets",
      verticalId: "v-pets",
      theme: "Practical pet care",
      audiences: ["Pet owners"],
      tone: "Friendly",
      company: "NGC",
      groups: ["taboola", "ngc"],
    });
  });

  it("leaves every other field at the wizard defaults, and doesn't touch the defaults", () => {
    const form = buildWizardForm(input({ preferred_days: ["Monday"] }));
    const changed = new Set([
      "pagesProjectName",
      "siteName",
      "vertical",
      "topics",
      "topics_v2",
      "preferredDays",
      "articlesPerDay",
      "logoHeight",
      "logoHeightFooter",
      "menuItemFontSize",
    ]);
    const rest = Object.fromEntries(Object.entries(form).filter(([k]) => !changed.has(k)));
    const defaults = Object.fromEntries(Object.entries(DEFAULT_WIZARD_FORM).filter(([k]) => !changed.has(k)));
    expect(rest).toEqual(defaults);
    // The result is a mutable copy, not the frozen defaults.
    form.themeColors.primary = "#000000";
    expect(DEFAULT_WIZARD_FORM.themeColors.primary).toBe("#1a1a2e");
  });
});
