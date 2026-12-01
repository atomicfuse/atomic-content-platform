# Audit: brand-safety screen for source stories + writing rules
**Date:** 2026-12-01 15:10 UTC
**Triggered by:** "yes go ahead with 1 narrow and 3" … "no need my approval on the spec, do it"
**Session type:** Coding
**Jira:** None

## Recent context
**Last session:** Network brand-safety audit (2026-12-01) — deleted 1,931 articles on staging, backlink 301 map for Michal (`docs/audit-logs/2026-12-01-0944-network-brand-safety-audit.md`)
**Session before:** Article counts / staging banner (2026-07-19)
**Relevant to this session:** the audit showed the pipeline only checks slugs (`lib/brand-safety.ts`); 784 of the deletions were unsafe source topics, 708 sensational framing.

## Goal
Skip clearly brand-unsafe source stories before writing (narrow screen, logged) and add brand-safety rules to the shared writing prompts.

## Pre-flight checks
| Check | Result | Notes |
|-------|--------|-------|
| tsc --noEmit | see Final verification | |
| npm test (baseline) | PASS (958 tests, 102 files) | content-pipeline, before changes |

## Investigation
- `processItem` (agent.ts) is the single entry for writing an aggregator item; it already returns `skipped` for short-summary / non-English items, and the per-topic loop moves on to backup candidates (`candidateLimit(target) = target + max(2, ceil(target/2))`).
- `classifyContent` (router.ts) is rule-based — no existing AI call to piggyback on, so the screen is one new call per candidate.
- Prompt rules shared by all article generators live in `prompts/core.ts` `craftRulesSection()` (already has a "Tone Safety Valve").
- Starvation risk: skipped items are not remembered, so an unsafe item would be re-fetched every run and take a candidate slot → solved with an in-memory verdict cache checked in the fetch loops.

## Changes

### Change 1: story-screen module
**File:** `services/content-pipeline/src/lib/story-screen.ts` — Create
**Why:** no check existed on the story an article is written about.
**What changed:** `screenSourceStory(item)` → one `generateContent` call with a narrow GARM prompt (`storyScreenPrompt`), parsed by `parseStoryVerdict` (`{safe, category, reason}`); returns null on provider error / unreadable answer (fail open); in-memory verdict cache by item id (max 5,000, oldest evicted); `isKnownUnsafeStory(id)`.
**Verification:** tsc PASS; `story-screen.test.ts` 13/13.

### Change 2: wire into the generation agent
**File:** `services/content-pipeline/src/agents/content-generation/agent.ts` — Modify
**What changed:** `processItem` screens after the summary/language checks; unsafe → `{status: "skipped", reason: "brand safety: <category> — <reason>"}` + `[brand-safety]` log; screen cost recorded via `recordTextUsage`. Known-unsafe ids skipped in both per-topic fetch loops and in `fetchNewItemsForBundle`.
**Verification:** tsc PASS; `agent.test.ts` 22/22 (4 new; screen + recorder mocked so ordered AI replies stay dedicated to article generation).

### Change 3: brand-safety writing rules
**File:** `services/content-pipeline/src/agents/content-generation/prompts/core.ts` — Modify
**What changed:** `SENSATIONAL_WORDS` + `brandSafetySection()` (framing, banned headline words, respect for real people, health as wellness, no detours into unsafe topics, alcohol as culture), appended to `craftRulesSection()` → every sourced and dedicated article prompt. "exposed" left out of the banned words (decor sites use "exposed brick").
**Verification:** tsc PASS; `build-prompts.test.ts` 2 new tests.

### Change 4: docs
`CLAUDE.md` landmine #41; `docs/bugs.md` (title/body mismatch bug); `docs/notes.md` (brand-safety follow-ups); spec + plan in `docs/superpowers/`.

## Decisions

### Decision: where to screen
**Alternatives considered:**
1. **In the fetch loops** — unsafe items never take a slot, but one AI call per fetched item (up to 100 per topic) and four fetch paths to change.
2. **In processItem (chosen)** — one call only for candidates actually about to be written; skipped → next backup, as today.
**Chosen approach:** 2, plus a cheap known-unsafe id check in the per-topic fetch loops so a rejected item never takes a slot again.
**Trade-offs accepted:** the cache is in memory — after a restart each unsafe item is screened once more.

### Decision: fail open
**Alternatives considered:**
1. **Fail closed** — skip the story when the screen errors; safer, but an AI outage would stop all article production.
2. **Fail open (chosen)** — write as today and log a warning.
**Trade-offs accepted:** during an AI outage unsafe stories can get through (the writer itself would also be down in most outages).

### Decision: narrow scope
Per Asaf: block only clearly unsafe main subjects (the 784 "brand safety" deletions); sensational framing is handled by the prompt rules, not by skipping.

## Testing

### Tests written this session
- `src/__tests__/story-screen.test.ts` — parsing, prompt content, unsafe/safe verdicts, cache, no-id, fail-open on error and on garbage, eviction (13 tests)
- `src/__tests__/agent.test.ts` — screen rejects → skipped and no article call; fail-open → created; cost recorded; known-unsafe id never takes a slot (4 tests)
- `src/__tests__/build-prompts.test.ts` — brand-safety rules in sourced + original prompts, banned words present (2 tests)

### Test runner output
**File:** `docs/test-results/2026-12-01-1510-source-story-brand-safety.txt`
**Before:** 958 passing (102 files) · **After:** 977 passing (103 files) · **Delta:** +19 · **Status:** all green

### Real-model smoke test (not committed — scratch script)
32 articles from the audit run through the real screen: KEEP 12/12 safe (no false positives); brand-safety deletions 8/12 blocked (4 borderline passed: celebrity remarks on politics, comedy + politics, UFO-belief essay, celebrity mental-health memoir); sensational-framing deletions 8/8 safe (by design — handled by the prompt rules).

### UI verification
Backend-only.

## Final verification
| Check | Result | Notes |
|-------|--------|-------|
| tsc --noEmit | PASS | content-pipeline |
| npm run lint | SKIP | no lint script in content-pipeline |
| npm test (full suite) | PASS (977, Δ +19) | see test-results file |
| UI verification | N/A | backend-only |

**Files touched:** `src/lib/story-screen.ts` (created), `src/agents/content-generation/agent.ts`, `src/agents/content-generation/prompts/core.ts`, `CLAUDE.md`, `docs/bugs.md`, `docs/notes.md`
**Test files touched:** `src/__tests__/story-screen.test.ts` (created), `src/__tests__/agent.test.ts`, `src/__tests__/build-prompts.test.ts`

## Post-deploy verification
- [ ] Pipeline logs show `[brand-safety] Skipping source story …` lines for some candidates within a day.
- [ ] Daily article counts per site unchanged (backup candidates replace skipped stories); watch topics that produce 0 for several runs.
- [ ] Cost events show an extra small text call per candidate.
- [ ] Spot-check new headlines for banned sensational words.
**Cannot be tested locally because:** real aggregator traffic + scheduler only run in production; local test = a manual "Generate" in `grid dev`.

## CLAUDE.md updates
Added landmine #41 (story screen + brand-safety prompt rules + test-mocking note). Checked: Writer Invariant, Common Commands, env vars — unchanged (no new env vars or commands).

## Docs sync
**Read:** docs/bugs.md (docs/backlog.md does not exist)
**Added to bugs.md:** Content pipeline — "Some articles have a body unrelated to their title" (not [High]; 2 [High] open)
**Added to notes.md:** "Brand-safety / MFA follow-ups (from 2026-12-01)"

## Session completion checklist
- [x] Audit log created before code
- [x] Recent context populated
- [x] Pre-flight baseline recorded (958)
- [x] Every file change has an entry with verification
- [x] Decisions logged with alternatives
- [x] Test files written alongside code
- [x] Full suite output saved
- [x] Test-count delta stated (958 → 977)
- [x] UI: N/A backend-only
- [x] Post-deploy verification filled
- [x] CLAUDE.md updated
- [x] Docs synced
- [x] Session summary created
- [ ] Committed — waiting for Asaf's local test + approval
