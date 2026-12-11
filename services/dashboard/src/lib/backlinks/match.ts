import { topicSlug } from "@/lib/topic-match";

/**
 * Pick where an old backlink path should 301 to on the new site. Deterministic
 * word overlap (no AI), so the same input always gives the same CSV:
 *   1. the best article by Jaccard overlap with its title or slug (>= 0.25);
 *   2. otherwise the best menu topic (>= 0.34) -> /category/<topicSlug>;
 *   3. otherwise legal words -> /terms, contact words -> /contact;
 *   4. otherwise the homepage.
 */

export type TargetMatch = "article" | "topic" | "legal" | "home";

export interface TargetSite {
  articles: ReadonlyArray<{ slug: string; title?: string; topics?: string[] }>;
  topics: ReadonlyArray<string>;
}

export interface Target {
  to: string;
  match: TargetMatch;
  score: number;
}

export const ARTICLE_MIN_SCORE = 0.25;
export const TOPIC_MIN_SCORE = 0.34;

const IGNORED = new Set([
  // English stop-words
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "at", "by", "from", "as",
  "is", "are", "was", "were", "be", "it", "its", "this", "that", "do", "so", "how", "what", "why",
  "when", "your", "you", "we", "our", "my",
  // URL furniture that says nothing about the page
  "category", "categories", "tag", "tags", "page", "pages", "post", "posts", "archive", "archives",
  "index", "html", "htm", "php", "asp", "aspx", "pdf", "amp", "wp", "content", "uploads", "www",
]);

const LEGAL_WORDS = new Set([
  "legal", "legale", "legales", "terms", "term", "conditions", "condition", "cgv", "cgu", "tos",
  "mentions", "mention", "privacy", "disclaimer", "policy", "cookie", "cookies", "impressum", "imprint",
]);
const CONTACT_WORDS = new Set([
  "contact", "contacts", "kontakt", "contacto", "contactez", "devis", "quote", "enquiry", "inquiry",
  "renseignement", "renseignements",
]);

/** Crude plural folding so "recipes" meets "recipe" and "tacos" meets "taco". */
function stem(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

function rawWords(text: string): string[] {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    /* keep the raw text */
  }
  return decoded
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(" ")
    .filter((w) => w.length > 1 && !/^\d+$/.test(w));
}

/** Meaningful, plural-folded words of a path, slug or title. */
export function wordTokens(text: string): Set<string> {
  return new Set(rawWords(text).filter((w) => !IGNORED.has(w)).map(stem));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Highest score wins; ties go to the key that sorts first, so input order never matters. */
function best<T>(items: ReadonlyArray<T>, score: (t: T) => number, key: (t: T) => string): { item: T; score: number } | null {
  let top: { item: T; score: number } | null = null;
  for (const item of items) {
    const s = score(item);
    if (s <= 0) continue;
    if (!top || s > top.score || (s === top.score && key(item) < key(top.item))) top = { item, score: s };
  }
  return top;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export function pickTarget(oldPath: string, site: TargetSite): Target {
  const path = wordTokens(oldPath);
  if (path.size === 0) return { to: "/", match: "home", score: 0 };

  const article = best(
    site.articles,
    (a) => Math.max(jaccard(path, wordTokens(a.title ?? "")), jaccard(path, wordTokens(a.slug))),
    (a) => a.slug,
  );
  if (article && article.score >= ARTICLE_MIN_SCORE) {
    return { to: `/${article.item.slug}`, match: "article", score: round(article.score) };
  }

  const topic = best(site.topics, (t) => jaccard(path, wordTokens(t)), (t) => topicSlug(t));
  if (topic && topic.score >= TOPIC_MIN_SCORE) {
    return { to: `/category/${topicSlug(topic.item)}`, match: "topic", score: round(topic.score) };
  }

  // Legal/contact words are checked on the unfiltered words ("terms" etc. are not stop-words anyway).
  const words = rawWords(oldPath);
  if (words.some((w) => CONTACT_WORDS.has(w))) return { to: "/contact", match: "legal", score: 0 };
  if (words.some((w) => LEGAL_WORDS.has(w))) return { to: "/terms", match: "legal", score: 0 };
  return { to: "/", match: "home", score: 0 };
}
