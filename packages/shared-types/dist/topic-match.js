"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.topicSlug = topicSlug;
exports.articleBelongsToTopic = articleBelongsToTopic;
/** Menu-topic slug: lowercase, whitespace runs become a dash. */
function topicSlug(name) {
    return name.toLowerCase().replace(/\s+/g, "-");
}
/**
 * True if the article belongs to the given topic page.
 * New model: a non-empty `topics` array matches by slug or display name.
 * Legacy model: otherwise any tag slug matches.
 */
function articleBelongsToTopic(a, slug, displayName) {
    if (Array.isArray(a.topics) && a.topics.length > 0) {
        return a.topics.some((n) => topicSlug(n) === slug.toLowerCase() || n.toLowerCase() === displayName.toLowerCase());
    }
    return a.tags.some((t) => topicSlug(t) === slug.toLowerCase());
}
//# sourceMappingURL=topic-match.js.map