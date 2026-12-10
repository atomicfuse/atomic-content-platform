/**
 * Copy of packages/shared-types/src/topic-match.ts. Keep the two files identical
 * (topic-match.parity.test.ts checks it).
 * The dashboard does not depend on @atomic-platform/shared-types: its Docker
 * build runs a plain `npm install` with only services/dashboard as context.
 */
/** Menu-topic slug: lowercase, whitespace runs become a dash. */
export function topicSlug(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "-");
}

/**
 * True if the article belongs to the given topic page.
 * New model: a non-empty `topics` array matches by slug or display name.
 * Legacy model: otherwise any tag slug matches.
 */
export function articleBelongsToTopic(
  a: { topics?: string[]; tags: string[] },
  slug: string,
  displayName: string,
): boolean {
  if (Array.isArray(a.topics) && a.topics.length > 0) {
    return a.topics.some(
      (n) => topicSlug(n) === slug.toLowerCase() || n.toLowerCase() === displayName.toLowerCase(),
    );
  }
  return a.tags.some((t) => topicSlug(t) === slug.toLowerCase());
}
