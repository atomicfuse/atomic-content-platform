/** Menu-topic slug: lowercase, whitespace runs become a dash. */
export declare function topicSlug(name: string): string;
/**
 * True if the article belongs to the given topic page.
 * New model: a non-empty `topics` array matches by slug or display name.
 * Legacy model: otherwise any tag slug matches.
 */
export declare function articleBelongsToTopic(a: {
    topics?: string[];
    tags: string[];
}, slug: string, displayName: string): boolean;
//# sourceMappingURL=topic-match.d.ts.map