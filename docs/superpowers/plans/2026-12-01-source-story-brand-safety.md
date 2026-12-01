# Plan: source-story brand-safety screen + writing rules

Spec: `docs/superpowers/specs/2026-12-01-source-story-brand-safety.md`

### Task 1: story-screen module
Files:
- Create: `services/content-pipeline/src/lib/story-screen.ts`
- Create test: `services/content-pipeline/src/__tests__/story-screen.test.ts`

- [ ] Write failing tests (parse, screen safe/unsafe/fail-open, cache, known-unsafe, prompt content)
- [ ] Implement `parseStoryVerdict`, `storyScreenPrompt`, `screenSourceStory`, `isKnownUnsafeStory`, cache
- [ ] Tests pass

### Task 2: wire into the generation agent
Files:
- Modify: `services/content-pipeline/src/agents/content-generation/agent.ts` (processItem + per-topic fetch loops)
- Modify test: `services/content-pipeline/src/__tests__/agent.test.ts`

- [ ] Write failing test: unsafe item → skipped, no article generation
- [ ] Implement the call in processItem (after summary/language checks) + known-unsafe skip in both fetch loops
- [ ] Mock the screen as safe in other agent test files that reach processItem
- [ ] Tests pass

### Task 3: brand-safety writing rules
Files:
- Modify: `services/content-pipeline/src/agents/content-generation/prompts/core.ts`
- Modify test: `services/content-pipeline/src/__tests__/prompts.test.ts`

- [ ] Write failing test: craft rules include the brand-safety block
- [ ] Add the block to `craftRulesSection()`
- [ ] Tests pass

### Task 4: verify
- [ ] `pnpm typecheck`, full `pnpm test` with output in `docs/test-results/`
- [ ] Docs: CLAUDE.md landmine update, audit log, session summary
