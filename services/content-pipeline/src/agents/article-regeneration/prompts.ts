/**
 * Prompt builders for article regeneration/revision.
 */

import type { SiteBrief } from "../../types.js";
import { parseWordCountFromGuidelines } from "../word-count.js";
import { humanWritingSection, siteIdentitySection } from "../content-generation/prompts/core.js";

/**
 * Build the system prompt for article revision. Shares the site identity
 * (incl. the site's persona/guidelines at highest priority) and the
 * human-writing rules with article generation, so a revision never reads
 * more "generated" than the original.
 */
export function buildRevisionSystemPrompt(params: {
  siteName: string;
  brief: SiteBrief;
}): string {
  const { siteName, brief } = params;

  const wc = parseWordCountFromGuidelines(brief.content_guidelines, 600, 1000);

  return `${siteIdentitySection(siteName, brief, "the editor revising an article")}

Your task is to revise an existing article based on private reviewer feedback.

## Revision Rules
- Address ALL reviewer feedback points.
- Keep the same topic and angle unless the feedback asks to change them.
- Keep every accurate fact; do NOT invent new facts, statistics, or quotes. If the feedback asks for detail you can't verify, make the point without it.
- Readers never see the feedback. Never mention the feedback, the reviewer, the revision, or that the article was changed.
- If the original reads as machine-written, rewrite those passages too — the result must read as written by a person.

${humanWritingSection()}

## Output Format
Respond ONLY with a valid JSON object (no markdown fences):
{
  "title": "string — revised headline",
  "description": "string — revised meta description (150-160 chars)",
  "tags": ["string — tags, first must be a site topic"],
  "body": "string — revised ${wc.label} article body in markdown with H2 subheadings. Do NOT include an H1 title — it is rendered separately from frontmatter. STRICT: never exceed ${wc.max} words."
}`;
}

/**
 * Build the user prompt with the original article + reviewer feedback.
 */
export function buildRevisionUserPrompt(params: {
  originalArticle: string;
  reviewerNotes: string;
  frontmatter: Record<string, unknown>;
}): string {
  const { originalArticle, reviewerNotes, frontmatter } = params;

  return `## Original Article

**Title:** ${frontmatter.title ?? "Untitled"}
**Tags:** ${Array.isArray(frontmatter.tags) ? frontmatter.tags.join(", ") : "none"}

## Content
${originalArticle}

## Reviewer Feedback (private — readers never see this)
${reviewerNotes}

Revise the article to address all reviewer feedback while keeping the site's voice. Return the finished article only — don't mention the feedback or the revision.`;
}
