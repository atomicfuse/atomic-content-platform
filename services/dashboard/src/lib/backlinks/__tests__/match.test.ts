// @vitest-environment node
import { describe, it, expect } from "vitest";
import { pickTarget } from "../match";

const sunsetfare = {
  articles: [
    { slug: "easy-birria-tacos-recipe", title: "Easy Birria Tacos Recipe", topics: ["World Cuisine"] },
    { slug: "one-pan-quinoa-dinner", title: "One-Pan Quinoa Dinner", topics: ["Healthy Eating"] },
    { slug: "glazed-apple-donuts", title: "Glazed Apple Donuts", topics: ["Desserts & Baking"] },
  ],
  topics: ["Easy Recipes", "World Cuisine", "Healthy Eating", "Desserts & Baking"],
};

describe("pickTarget", () => {
  it("maps an old recipe path to the matching article", () => {
    const t = pickTarget("/recipes/birria-tacos", sunsetfare);
    expect(t.to).toBe("/easy-birria-tacos-recipe");
    expect(t.match).toBe("article");
    expect(t.score).toBeGreaterThanOrEqual(0.25);
  });

  it("falls back to a topic page using the site-worker topic slug", () => {
    expect(pickTarget("/category/world-cuisine/", sunsetfare)).toEqual({
      to: "/category/world-cuisine",
      match: "topic",
      score: 1,
    });
    expect(pickTarget("/desserts-baking", sunsetfare).to).toBe("/category/desserts-&-baking");
  });

  it("sends an unrelated page to the homepage", () => {
    expect(pickTarget("/agency", sunsetfare)).toEqual({ to: "/", match: "home", score: 0 });
    expect(pickTarget("/", sunsetfare)).toEqual({ to: "/", match: "home", score: 0 });
  });

  it("sends legal pages to /terms and contact pages to /contact", () => {
    expect(pickTarget("/legal-notice", sunsetfare)).toEqual({ to: "/terms", match: "legal", score: 0 });
    expect(pickTarget("/pages/nos-tarifs/conditions-generales-de-ventes.html", sunsetfare).to).toBe("/terms");
    expect(pickTarget("/contact/demande-de-renseignements.html/", sunsetfare)).toEqual({
      to: "/contact",
      match: "legal",
      score: 0,
    });
  });

  it("folds accents (combining marks U+0300-U+036F) so French paths meet plain titles", () => {
    const site = { articles: [{ slug: "gateau-creme-brulee", title: "Gateau Creme Brulee", topics: [] }], topics: [] };
    expect(pickTarget("/g%C3%A2teau-cr%C3%A8me-br%C3%BBl%C3%A9e", site).to).toBe("/gateau-creme-brulee");
    expect(pickTarget("/gâteau-crème-brûlée", site).to).toBe("/gateau-creme-brulee");
  });

  it("is deterministic: equal scores pick the slug that sorts first", () => {
    const site = {
      articles: [
        { slug: "z-garden-tips", title: "Garden Tips", topics: [] },
        { slug: "a-garden-tips", title: "Garden Tips", topics: [] },
      ],
      topics: [],
    };
    expect(pickTarget("/garden-tips", site).to).toBe("/a-garden-tips");
    expect(pickTarget("/garden-tips", { ...site, articles: [...site.articles].reverse() }).to).toBe("/a-garden-tips");
  });
});
