# Spec: brand-safety screen for source stories + brand-safety writing rules

**Date:** 2026-12-01 · **Approved by:** Asaf ("go ahead with 1 narrow and 3"; spec approval waived)
**Context:** the 2026-12-01 network audit deleted 1,931 articles (`docs/audit-logs/2026-12-01-0944-network-brand-safety-audit.md`). Today's only brand-safety guard (`lib/brand-safety.ts`) checks the URL slug, not the story.

## Goal
Stop the content pipeline from writing articles about clearly brand-unsafe source stories, and make every generated article avoid sensational / negative framing — with the smallest change that does it.

## Architecture
1. **Story screen (new, `src/lib/story-screen.ts`).** Before an aggregator item is written (`processItem` in `agents/content-generation/agent.ts`, after the summary/language checks), one AI call (`generateContent`, the existing provider chain) reads the item's title, description and summary and answers `{"safe": boolean, "category": string, "reason": string}`.
   - Narrow scope — blocks only when the story's MAIN subject is: real-world crime / violence / arrests / trials; real-world death, tragedy, disasters with casualties; war, military conflict, terrorism; politics (elections, partisan figures, government controversy, immigration, abortion, guns); serious disease as the main subject (cancer, dementia, terminal illness, outbreaks); suicide, self-harm, eating disorders; illegal drugs or drug abuse; gambling / betting / casinos; sexual or adult content.
   - Never blocks for: fictional plots (TV/film/games), sensational wording alone, alcohol/wine, general health & wellness, entertainment, sports results, science, business.
   - Unsafe → `processItem` returns `{status: "skipped", reason: "brand safety: <category> — <reason>"}`; the run loop already moves to the next backup candidate (`candidateLimit`).
   - Verdicts are cached in memory by aggregator item id (bounded); a known-unsafe id is skipped in the per-topic fetch loops like a duplicate, so it never takes a candidate slot again and is never re-screened while the process lives.
   - Cost recorded via `recordTextUsage` (same as quality scoring).
2. **Writing rules (prompts/core.ts).** A "Brand Safety" rule block added to `craftRulesSection()` (used by every article generator): no sensational/negative headline words, no tragedy/crime angle on safe topics, health as wellness not disease, no gossip-feud framing, real people treated respectfully.

## Error handling
- Screen fails (all providers down) or the answer is unreadable → **fail open**: log a warning, write the article as today. Production never stops because of the screen.
- Missing summary/description → screen title alone.

## Edge cases
- Item without id → no caching, still screened.
- Cache bound: 5,000 ids, oldest evicted first.
- Dedicated (user-requested) articles do not go through `processItem` → not screened (out of scope), but they get the prompt rules.

## Test plan
- `src/__tests__/story-screen.test.ts`: verdict parsing (plain JSON, fenced JSON, garbage → null); unsafe verdict → skipped; safe → passes; provider error → fail open (null); cache hit makes no second AI call; `isKnownUnsafeStory` after an unsafe verdict; prompt contains title + summary + narrow category list.
- `src/__tests__/agent.test.ts`: processItem skips an item the screen rejects (no generation call), and writes normally when the screen passes or fails open.
- `src/__tests__/prompts.test.ts` / `build-prompts.test.ts`: craft rules contain the brand-safety block.
- Full suite + typecheck; output saved to `docs/test-results/`.

## Out of scope
Checking the finished article (step 2), off-topic detection, medium-risk blocking, persisting verdicts across restarts, dashboard UI, dedicated-article screening.
