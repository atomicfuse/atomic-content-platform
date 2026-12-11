# Phase 2 — Site Setup, Go-Live, Vetting & Backlinks (MCP) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Claude do the whole new-site flow through the Site Platform MCP:
- suggest topics → create the site → fill topics → set GA, groups, schedule and header sizes;
- attach the real domain → Apply to Live → verify;
- vet domains and build the backlink-redirect CSV;
- import Similarweb data.

All of it with confirmations on anything that touches live sites.

**Architecture:**
- **Same MCP, same wrapper.** New tools are added to the live `/api/mcp` endpoint (`services/dashboard/src/lib/mcp`) through the existing `defineTool` wrapper, which already handles roles, rate limits, the audit log, the 40 s timeout and `UserError`.
- **Lib cores, not server actions.** Every tool calls a plain lib function, never a `"use server"` action: actions call `requireRole`, which needs a browser session. The server actions and the `/api/sites/save` route become thin wrappers over those cores.
- **Background jobs.** Work longer than 40 s runs as an in-process **MCP job**, recorded in Mongo, with a heartbeat. Claude polls it with `get_job`.
- **One create at a time.** Site creation and domain attaching are serialised network-wide by a Mongo lock.

**Tech Stack:** Next.js 15.5, `@modelcontextprotocol/sdk@1.32.2`, zod 3, MongoDB 7, Octokit, Cloudflare API (existing `lib/cloudflare.ts`), Node `dns/promises`, Vitest 3.

**Spec:** `docs/superpowers/specs/2026-12-10-site-platform-mcp-design.md`, sections "Site setup and go-live (Phase 2)", "Domains (Phase 2)", "Backlink redirects (Phase 2)", "Similarweb (Phase 2, small)", "Long-running work", "Safety", "Skills that sit on top".
**Runbook (the behaviour these tools automate):** `docs/runbooks/new-sites.md`.
**Builds on:** Phases 0 and 1, live since PR #271 and #272. Reuse:
- `defineTool`, `UserError`, `McpCtx` (`lib/mcp/define-tool.ts`);
- `createConfirm` / `useConfirm` (`lib/mcp/confirm.ts`);
- `findSite` / `resolveSiteId` (`lib/mcp/site-id.ts`);
- `computeTopicCoverage`, `loadArticles` (`lib/mcp/tools/read.ts`);
- `fill_topics` / `generate_*` (`lib/mcp/tools/content.ts`);
- `publishStagingToProductionCore` (`lib/publish-staging.ts`);
- `deleteArticleFromStagingCore` (`lib/site-actions.ts`).

## Global Constraints

- Everything from the Phase 0/1 Global Constraints still applies:
  - TS strict, no `any`, explicit return types;
  - work on `asaf-dev`, stage specific files, use the commit trailer;
  - **local testing gate**: Asaf tests before any push or plug;
  - **no `grid plug` without asking**;
  - placeholder test emails only;
  - every MCP request returns within 50 s;
  - throw `UserError` for any message the person should see.
- **Confirmations.** `attach_domain`, `publish_live` and a `launch_site` continuation use the existing two-step `confirm_token` flow plus `destructive: true`. The dry-run result says exactly what will happen.
- **Roles and limits.** Every tool in this phase needs `editor`, except the read tools (`list_available_zones`, `pending_changes`, `verify_live`), which need `viewer`. Rate limits per person per tool:
  - `create_site` and `launch_site`: 3/min;
  - `vet_domains` and `build_backlink_redirects`: 5/min;
  - other writes: 10/min;
  - reads: 60/min.
- **Site defaults** come from Asaf's bar in the runbook:
  - 4–5 menu topics;
  - `articles_per_day: 1`;
  - **1–2 preferred days, random weekdays if not given**;
  - target 30–35 articles;
  - every menu topic at least 3;
  - group `ready` before going live;
  - header sizes `logo_height 62` (56 for long names), `logo_height_footer 76`, `menu_item_font_size 15`.
- **Validation ranges** (from the Site Theme UI):
  - `logo_height` 32–96, step 2;
  - `logo_height_footer` 24–96, step 2;
  - `menu_item_font_size` 10–24;
  - GA4 must match `^G-[A-Z0-9]{6,12}$`;
  - slug must match `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`, with no doubled hyphens and not reserved (`isReservedSiteId`).
- **Backlink CSV format** (exact): no header, 7 columns `source,target,301,FALSE,TRUE,FALSE,FALSE`.
  - The source has no scheme; the target is a full `https://` URL.
  - Each path is listed with and without a trailing slash; file names (`.html`, `.htm`, `.pdf`, `.php`, `.asp`, `.aspx`) appear once.
  - `&` in a target is written as `%26`.
- **Never do these here:**
  - log in to ExpiredDomains or Majestic from the server;
  - write to Cloudflare Bulk Redirects;
  - create GA4 properties (the browser skill does that; `create_ga4_property` stays a later option);
  - buy domains.

## Review Focus

1. **A replica restarts mid-job.** The job must end `interrupted` (stale heartbeat > 2 min) and `resume_job` must continue from its last finished step, without re-running a finished create → test in Task 2.
2. **Two `create_site` calls at once,** from two people or two replicas. The second waits for the lock or fails clearly; neither may drop the other from `dashboard-index.yaml` → test in Tasks 1 and 2.
3. **`publish_live` on a site with an empty topic, no GA or no `ready` group** is refused with the reasons, unless `override_checks` names them. The override is audited → test in Task 6.
4. **A confirm token reused on another site or with changed input** is refused (existing `useConfirm` behaviour; prove it for `attach_domain` and `publish_live`) → test in Tasks 5 and 6.
5. **Backlink sources that are real pages on the new site** are never redirected, and **targets that don't return 200** are dropped → test in Task 10.

---

## File Structure (all under `services/dashboard/` unless noted)

| File | Responsibility |
|---|---|
| `src/lib/site-create.ts` (create) | `createSiteCore(form)` — body of `createSiteAndBuildStaging`; `buildWizardForm(input)` — wizard defaults + MCP input → `WizardFormData` |
| `src/lib/wizard-defaults.ts` (create) | `DEFAULT_WIZARD_FORM` moved out of `src/app/wizard/page.tsx` (page imports it) |
| `src/lib/site-domain.ts` (create) | `attachCustomDomainCore`, `getAvailableZonesCore`, `goLiveCore` |
| `src/lib/site-config-save.ts` (create) | `saveSiteConfigCore(input)` — body of `/api/sites/save`; route becomes a thin wrapper |
| `src/lib/github.ts` (modify) | `addSitesToIndex` and the attach/detach index writes use the `updateSiteInIndex` retry pattern |
| `src/actions/wizard.ts` (modify) | actions = `requireRole` + core |
| `src/lib/mcp/jobs.ts` (create) | MCP job runner: `startJob`, `getMcpJob`, `listJobs`, `resumeJob`, heartbeat, steps |
| `src/lib/mcp/locks.ts` (create) | Mongo lock `withLock(name, ttlMs, fn)` |
| `src/lib/mcp/tools/setup.ts` (create) | `suggest_topics`, `create_site`, `update_site`, `list_available_zones`, `attach_domain`, `pending_changes`, `publish_live`, `verify_live`, `launch_site`, `resume_job`, `list_my_jobs` |
| `src/lib/mcp/tools/domains.ts` (create) | `vet_domains`, `build_backlink_redirects`, `import_similarweb` |
| `src/lib/domain-vetting/*.ts` (create) | `rdap.ts`, `safe-browsing.ts`, `dnsbl.ts`, `wayback.ts`, `red-flags.ts`, `vet.ts` (port of `vet_domains.py`) |
| `src/lib/backlinks/*.ts` (create) | `filter.ts`, `match.ts`, `csv.ts`, `build.ts` |
| `src/lib/mcp/tools/read.ts` (modify) | `get_job` also reads MCP jobs (ids `mcpjob_…`) |
| `tools/skills/new-site/SKILL.md`, `tools/skills/domain-vetting/` (create, repo root) | skills: team rules + browser steps (ExpiredDomains, Majestic, GA4) calling the MCP |
| `public/guide/31-site-platform-mcp.md`, `docs/runbooks/new-sites.md` (modify) | document the new tools |

---

### Task 1: Lib cores for create, attach, go-live and save (no behaviour change)

**Files:**
- Create: `src/lib/site-create.ts`, `src/lib/wizard-defaults.ts`, `src/lib/site-domain.ts`, `src/lib/site-config-save.ts`
- Modify: `src/actions/wizard.ts`, `src/app/wizard/page.tsx`, `src/app/api/sites/save/route.ts`, `src/lib/github.ts`
- Test: `src/lib/__tests__/site-create.test.ts`, `site-domain.test.ts`, `site-config-save.test.ts`, `github-index-retry.test.ts`

**Interfaces (produced):**
- `createSiteCore(form: WizardFormData): Promise<{ stagingUrl: string; siteFolder: string }>`
- `getAvailableZonesCore(): Promise<Array<{ domain: string; zoneId: string }>>`
- `attachCustomDomainCore(domain: string, customDomain: string, zoneId: string): Promise<{ success: true }>`
- `goLiveCore(domain: string): Promise<{ status: "Ready" | "Live" }>`
- `saveSiteConfigCore(input: SaveSiteInput): Promise<SaveSiteResult>`
  - `SaveSiteInput` is the current route body type: `{ domain, configUpdates, logoBase64, footerLogoBase64?, faviconBase64, clearLogo?, clearFooterLogo? }`.
  - `SaveSiteResult` is `{ status: "ok"; authors?: unknown } | { status: "error"; httpStatus: 400 | 409 | 500; message: string }`.
- `DEFAULT_WIZARD_FORM: WizardFormData`

- [ ] **Step 1: Write failing tests.**
  - Each core runs with `auth` mocked to throw; the cores must never call it.
  - `createSiteAndBuildStaging` (the action) still calls `requireRole("editor")` and then delegates.
  - The save route returns the same status codes and bodies as before for an ok case, a missing-site 400, and a 409.
  - `addSitesToIndex` on a 409 re-reads fresh and retries up to 4 times (mock `writeDashboardIndex` to 409 once, then succeed). Two concurrent `addSitesToIndex` calls both end up in the index.
  - The attach index write uses the same retry.
- [ ] **Step 2: Run them to see them fail.** `pnpm vitest run src/lib/__tests__/site-create.test.ts src/lib/__tests__/site-domain.test.ts src/lib/__tests__/site-config-save.test.ts src/lib/__tests__/github-index-retry.test.ts` → FAIL.
- [ ] **Step 3: Move the bodies verbatim.**
  - Change only:
    - remove `requireRole`;
    - thread the return values;
    - `goLive` → `goLiveCore` returns the new status;
    - the save route's inline logic → `saveSiteConfigCore`, with `NextResponse` mapping left in the route.
  - `DEFAULT_FORM` moves to `wizard-defaults.ts` unchanged.
  - Convert `addSitesToIndex` and the attach/detach `writeDashboardIndex` calls to the optimistic retry loop `updateSiteInIndex` uses (fresh read, SHA write, up to 4 retries on 409/422).
- [ ] **Step 4: Run the full dashboard suite and typecheck.** Expected PASS (existing wizard, save and bulk-publish tests unchanged).
- [ ] **Step 5: Commit** — `refactor(dashboard): lib cores for site create, attach, go-live and save`.

### Task 2: MCP job runner and network-wide lock

**Files:**
- Create: `src/lib/mcp/jobs.ts`, `src/lib/mcp/locks.ts`
- Modify: `src/lib/mcp/collections.ts` (add `mcp_jobs`, indexed on `{owner:1, created_at:-1}`, `{status:1}`, TTL 30 days on `finished_at`; add `mcp_locks` with a TTL on `expires_at`), `src/lib/mcp/tools/read.ts` (`get_job`)
- Test: `src/lib/mcp/__tests__/jobs.test.ts`, `locks.test.ts`

**Interfaces:**
- `type JobStatus = "queued" | "running" | "waiting_confirm" | "done" | "failed" | "interrupted"`
- `interface JobStep { name: string; status: "pending" | "running" | "done" | "failed" | "skipped"; detail?: string; at?: Date }`
- `startJob<I, R>(kind: string, input: I, ctx: McpCtx, run: (job: JobHandle<I>) => Promise<R>): Promise<{ job_id: string }>`
  - Creates the doc, returns at once, and runs `run` detached with `void`/catch.
- `JobHandle<I> = { id, input, step(name, fn): Promise<T>, waitForConfirm(summary): Promise<never>, log(line) }`
  - `step` records progress and is skipped when already `done` (for resume).
  - `waitForConfirm` sets `waiting_confirm`, stores a summary plus a `confirm_token` from `createConfirm`, and ends the run.
- `getMcpJob(id, ctx): Promise<McpJobView>`. Non-admins only see their own jobs.
- `listJobs(ctx, limit)`
- `resumeJob(id, ctx, confirmToken?): Promise<{ job_id }>`
  - Restarts an `interrupted` job, or continues a `waiting_confirm` one when given a valid token.
  - It re-runs the registered `run` for that `kind`, and finished steps are skipped.
- A heartbeat every 10 s while running. `getMcpJob` reports `interrupted` when `running` and `heartbeat_at` is more than 2 min old.
- `withLock<T>(name: string, ttlMs: number, fn: () => Promise<T>, opts?: { waitMs?: number }): Promise<T>`
  - Uses `findOneAndUpdate` upsert on `{ _id: name, expires_at < now }`.
  - Polls every 2 s up to `waitMs` (default 0), then `UserError("Another site is being created right now; try again in a minute.")`.
  - Releases in `finally`.

- [ ] **Step 1: Write failing tests.**
  - `startJob` returns before `run` finishes, and the job reaches `done` with its result.
  - A throwing step → `failed` with the message, and later steps are not run.
  - A stale heartbeat → `interrupted`. `resumeJob` skips `done` steps (a counter proves the create step ran once).
  - `waitForConfirm` → `waiting_confirm` plus a summary. `resumeJob` without a valid token → `UserError`. With the token, it continues.
  - `get_job` with `mcpjob_…` returns the MCP job, and a pipeline id still goes to the pipeline.
  - `withLock`: a second caller with `waitMs 0` gets the `UserError`; after release it succeeds; an expired lock is taken over.
- [ ] **Step 2: Run to see them fail.** `pnpm vitest run src/lib/mcp/__tests__/jobs.test.ts src/lib/mcp/__tests__/locks.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Job ids are `mcpjob_` plus 16 random hex. Keep a `Map<kind, runner>` registry, filled by `registerJobKind(kind, run)` at module load of the tools files.
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP background jobs and network-wide lock`.

### Task 3: `suggest_topics` and `update_site`

**Files:**
- Create: `src/lib/mcp/tools/setup.ts` (the first two tools)
- Modify: `src/lib/mcp/server.ts` (register the setup tools)
- Test: `src/lib/mcp/__tests__/setup-tools.test.ts`

**Interfaces:**
- **`suggest_topics`** (editor, 10/min)
  - Input `{ site_name: string; vertical: string; theme?: string; tagline?: string; audience?: string; tone?: string; count?: 4|5 (default 5); avoid?: string[] }`.
  - Calls `requestTopicsFromGemini` / the `lib/topic-suggestions.ts` logic for names.
  - For each name, calls the pipeline `POST /propose-filter` (base `CONTENT_AGENT_URL` with the localhost fallback pattern from CLAUDE.md) with categories from `getAllCategories()` and tags from `getTopTags(300)`. Each call has a 20 s timeout and up to 2 retries on 5xx. The whole call stays under the 40 s budget: run topics in parallel; a topic that still fails comes back with `filter: null` and a note.
  - Returns `{ topics: [{ name, filter: { category_ids, tag_ids } | null, rationale? }] }`.
- **`update_site`** (editor, 10/min)
  - Input `{ site, ga4?, groups?: string[], vertical?, preferred_days?: Weekday[], articles_per_day?: 1|2, logo_height?, logo_height_footer?, menu_item_font_size? }`.
  - Validates against the Global Constraints ranges. `groups` must be existing group ids (`readGroupIds()` or equivalent from the network repo `groups/`); `vertical` must be in `getVerticals()`.
  - Calls `saveSiteConfigCore` with `configUpdates` mapped to:
    - `tracking: { ga4 }`, `groups`, `vertical`;
    - `preferredDays`, `articlesPerDay`;
    - `theme_logo_height`, `theme_logo_height_footer`, `theme_menu_item_font_size`.
  - Returns `{ updated: string[] }`.

- [ ] **Step 1: Write failing tests.**
  - **`suggest_topics`:** 5 names, each with a filter; one topic's propose fails twice then succeeds; one fails 3 times → `filter: null` with a note.
  - **`update_site` input checks:** `ga4: "G-ABC123XYZ9"` → `configUpdates.tracking.ga4`; `"UA-1"` → `UserError`; `logo_height: 100` → `UserError`; an unknown group → `UserError` listing the valid ones.
  - **`update_site` mapping:** `preferred_days: ["Thursday","Sunday"]` → `configUpdates.preferredDays`.
  - **Viewers:** a viewer gets "view-only".
- [ ] **Step 2: Run to see them fail.** `pnpm vitest run src/lib/mcp/__tests__/setup-tools.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP suggest_topics and update_site`.

### Task 4: `create_site` (background job)

**Files:**
- Modify: `src/lib/mcp/tools/setup.ts`, `src/lib/site-create.ts` (`buildWizardForm`)
- Test: `src/lib/mcp/__tests__/create-site.test.ts`, `src/lib/__tests__/build-wizard-form.test.ts`

**Interfaces:**
- `buildWizardForm(input: CreateSiteInput): WizardFormData`
  - `CreateSiteInput = { slug, domain?, site_name, tagline?, vertical, topics: Array<{ name: string; filter: { category_ids: string[]; tag_ids: string[] } | null }>, theme?, audience?, tone?, preferred_days?: Weekday[], articles_per_day?: 1|2, company?: "ATL"|"NGC", groups?: string[] }`.
  - It starts from `DEFAULT_WIZARD_FORM`.
  - `pagesProjectName = slug` and `topics = names`.
  - `topics_v2` are built from the filters; a topic without a filter gets `source: { type: "filter", category_ids: [], tag_ids: [] }`.
  - `preferredDays` is the given value, or 2 distinct random weekdays (Mon–Fri) chosen by an injectable `rng`. `articlesPerDay` defaults to 1.
- **`create_site`** (editor, 3/min)
  - Validates the slug and that there are 4–5 topics.
  - Starts the `create_site` job, whose steps are:
    1. **`lock`:** `withLock("site-create", 10 min, …, { waitMs: 30 000 })`.
    2. **`create`:** `createSiteCore(buildWizardForm(input))`.
    3. **`wait_preview`:** poll `HEAD stagingUrl` every 5 s, for up to 180 s, until 2xx. On timeout the step is `skipped`, with the note "preview still syncing; it usually appears within a few minutes".
  - Returns `{ job_id }`.
  - Job result: `{ site: slug, staging_url, preferred_days }`.

- [ ] **Step 1: Write failing tests.**
  - **`buildWizardForm`:**
    - given 5 topics, `topics_v2` has 5 entries with the filters;
    - no `preferred_days` with a seeded `rng` → exactly 2 distinct weekdays;
    - `articles_per_day` defaults to 1;
    - the rest of the defaults equal `DEFAULT_WIZARD_FORM`.
  - **`create_site` input checks:** 3 topics → `UserError`; slug `Bad_Slug` → `UserError`; a reserved slug → `UserError`.
  - **`create_site` job:**
    - a valid call returns a `job_id` immediately;
    - the job calls `createSiteCore` once with the built form, polls the preview (mocked 404, 404, 200), and ends `done` with `staging_url`;
    - a second concurrent `create_site` waits for the lock (both finish, in sequence).
- [ ] **Step 2: Run to see them fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP create_site as a background job`.

### Task 5: Domains — `list_available_zones` and `attach_domain`

**Files:**
- Modify: `src/lib/mcp/tools/setup.ts`
- Test: `src/lib/mcp/__tests__/attach-domain.test.ts`

**Interfaces:**
- **`list_available_zones`** (viewer, 60/min): `getAvailableZonesCore()` → `{ zones: [{ domain, zone_id }] }`.
- **`attach_domain`** (editor, 10/min, destructive)
  - Input `{ site, domain, confirm_token? }`. The zone id is looked up from `getAvailableZonesCore()` by domain, so it can't be typed wrong. Not found → `UserError("<domain> isn't an available Cloudflare zone. Add it to Cloudflare first.")`.
  - **Dry run** returns `{ dry_run: true, will: "Attach <domain> to <site>, register it on the worker, copy staging KV to production and turn on email routing. The site's status becomes Live.", confirm_token }`.
  - **With a token:** `withLock("site-create", 10 min, …, { waitMs: 30 000 })` around `attachCustomDomainCore`. It takes about 10–30 s; if it may exceed the budget, run it as a job instead (`attach_domain` returns `{ job_id }`), and decide by measuring in Step 3.

- [ ] **Step 1: Write failing tests.**
  - A dry run makes no core call and returns a token.
  - The token for site A used on site B, or with another domain → `UserError`.
  - A valid token → `attachCustomDomainCore(site, domain, zoneId)` once.
  - An unknown zone → `UserError`.
  - The tool is registered with `destructiveHint`.
- [ ] **Step 2: Run to see them fail.** → FAIL.
- [ ] **Step 3: Implement.** Measure `attachCustomDomainCore`'s duration against staging (or reason from the call count) and choose sync or job. Record the choice in the report.
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP attach_domain with confirmation`.

### Task 6: Go-live — `pending_changes`, `publish_live`, `verify_live`

**Files:**
- Modify: `src/lib/mcp/tools/setup.ts`
- Create: `src/lib/live-verify.ts`
- Test: `src/lib/mcp/__tests__/publish-live.test.ts`, `src/lib/__tests__/live-verify.test.ts`

**Interfaces:**
- **`pending_changes`** (viewer): `{ site }` → `comparePendingForSite` → `{ has_changes, files: [{ path, status }] }`.
- **`publish_live`** (editor, 10/min, destructive)
  - Input `{ site, confirm_token?, override_checks?: Array<"topics"|"ga4"|"ready_group"> }`.
  - **Checks:**
    - every menu topic ≥ 3 (`computeTopicCoverage(entry, 3, "staging")`);
    - the site config has `tracking.ga4` or a group that provides GA4 (resolve it through the existing config inheritance helper if one exists, otherwise site-level only, with a note);
    - `groups` includes `ready`.
  - **Failing checks without an override** → `UserError` listing every failed check and how to fix it.
  - **Dry run** → `{ dry_run: true, will: "<Make <site> Ready | Apply <n> staging changes to the live site>", checks, confirm_token }`.
  - **With a token:**
    - status `Staging` → `goLiveCore`;
    - otherwise → `publishStagingToProductionCore`.
  - Overrides are recorded in the audit input.
- **`verify_live`** (viewer, 60/min)
  - Input `{ site }`. The site must have a custom domain.
  - Fetches `https://<custom_domain>/`, one published article (newest from `loadArticles(entry, "live")`), one category page (`/category/<topicSlug(first topic)>`) and the GA island (the `/_server-islands/PixelLoader` request the homepage makes; parse its URL from the homepage HTML).
  - Returns `{ checks: [{ name, url, ok, status, note? }], all_ok }`. GA is ok when the island response contains the site's `G-` id.
  - Each fetch has a 10 s timeout.

- [ ] **Step 1: Write failing tests.**
  - **`publish_live` checks:**
    - with an empty topic → `UserError` naming the topic;
    - with `override_checks: ["topics"]` → the dry run passes and the audit input carries the override;
    - with no GA and no `ready` group → both listed.
  - **`publish_live` actions:**
    - a Staging site with a token → `goLiveCore`;
    - a Live site → `publishStagingToProductionCore`;
    - a reused token → `UserError`.
  - **`verify_live`:** all four ok → `all_ok`; the island missing the G- id → GA not ok; a 404 article → not ok.
- [ ] **Step 2: Run to see them fail.** → FAIL.
- [ ] **Step 3: Implement.** Check `packages/site-worker/src/layouts/BaseLayout.astro` for the exact PixelLoader island URL shape.
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP pending_changes, publish_live and verify_live`.

### Task 7: `launch_site`, `resume_job`, `list_my_jobs`

**Files:**
- Modify: `src/lib/mcp/tools/setup.ts`
- Test: `src/lib/mcp/__tests__/launch-site.test.ts`

**Interfaces:**
- **`launch_site`** (editor, 3/min)
  - Input: `CreateSiteInput` plus `{ ga4: string; custom_domain: string; header?: { logo_height?, logo_height_footer?, menu_item_font_size? } }`.
  - It's one job. Steps:
    1. `create` (as Task 4, under the lock).
    2. `fill`: `fill_topics` logic, target 30–35, min 3.
    3. `wait_articles`: poll the open jobs for the site every 60 s, for up to 45 min.
    4. `coverage`: if still short, record `needs_dedicated` topics and **stop** with `waiting_confirm`. The summary asks Claude to add dedicated articles and call `resume_job`.
    5. `settings`: `update_site` with ga4, `groups: ["ready"]` and the header defaults.
    6. `confirm_go_live`: `waitForConfirm` with a summary of the site, topics, counts, GA and domain.
    7. After `resume_job(job_id, confirm_token)`: `attach` (Task 5 core, under the lock), then `publish` (`goLiveCore` or the core), then `verify` (`verify_live`).
- **`resume_job`** (editor) → `resumeJob`.
- **`list_my_jobs`** (viewer) → the person's last 20 MCP jobs.

- [ ] **Step 1: Write failing tests.** All cores are mocked.
  - A full happy path stops at `confirm_go_live`, then completes after `resume_job` with the token.
  - Coverage short → stops with `needs_dedicated`. After `resume_job` it continues from `coverage` (the create step isn't re-run).
  - An interrupted job resumes without re-creating.
  - `list_my_jobs` shows only the caller's jobs.
- [ ] **Step 2: Run to see them fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP launch_site end-to-end job`.

### Task 8: `vet_domains` (server-side checks; port of `vet_domains.py`)

**Files:**
- Create: `src/lib/domain-vetting/{rdap,safe-browsing,dnsbl,wayback,red-flags,vet}.ts`, `src/lib/mcp/tools/domains.ts`
- Source to port: the `domain-vetting` skill's `scripts/vet_domains.py` and `references/red-flags.md`. Copy them into `tools/skills/domain-vetting/` in Task 11. Until then, the controller provides them at `/private/tmp/claude-501/-Users-asafcohen--claude-spares-spare-G0XTp2/0ccb4283-081b-4c6f-ae96-006b1c300027/scratchpad/domain-vetting/`.
- Test: `src/lib/domain-vetting/__tests__/*.test.ts`, `src/lib/mcp/__tests__/vet-domains.test.ts`

**Interfaces:**
- `checkRdap(domain): Promise<"free" | "registered" | "unknown">` (404 = free)
- `checkSafeBrowsing(domain): Promise<{ status: 1|2|3|4|5|6|null; verdict: "clean"|"no_data"|"unsafe"|"unknown" }>` (2/3 = unsafe)
- `checkDnsbl(domain): Promise<{ spamhaus: boolean|null; surbl: string|null }>`. Uses `dns/promises`; SURBL codes 8 = phishing, 16 = malware, 64 = abuse, 128 = cracked.
- `scanWayback(domain): Promise<{ urls: number; flagged: Array<{ url: string; reason: string }>; titles: Array<{ year: number; title: string }> }>`. Uses the CDX `url=<d>/*&fl=original&collapse=urlkey`, and fetches yearly snapshots one at a time, 5 s apart.
- `RED_FLAG_PATTERNS`: pharma slugs, knockoff brands, gambling words (zh/en), slot terms, adult. Copied from the skill's red-flags file and the Python script.
- `vetDomain(domain): Promise<{ domain, verdict: "buy"|"buy_with_note"|"avoid", reasons: string[], evidence }>`. The rules match the Python script.
- **`vet_domains`** (editor, 5/min)
  - Input `{ domains: string[] (1–20), majestic?: Array<{ domain, tf?, last_title?, anchors_flagged?: string[] }> }`. The Majestic data comes from the skill's browser step.
  - Runs as a job, because the Wayback pacing makes it slow. Majestic `last_title` with CJK gambling words → avoid.
  - Job result: a per-domain verdict list plus a Slack-ready text block (BUY / BUY, with a note / AVOID).

- [ ] **Step 1: Write failing tests** using fixture HTTP and DNS responses:
  - the December cases: `tanggera.com` → avoid (gambling titles); `germinategardens.com` → avoid (pharma URLs); `philadelphiacityguide.com` → avoid (Safe Browsing 3); `totemcontent.com` → buy; `justladycake.com` → buy_with_note;
  - RDAP 404 → free;
  - a SURBL 127.0.0.64 → abuse;
  - Safe Browsing parse of `"sb.ssr",3`.
- [ ] **Step 2: Run to see them fail.** → FAIL.
- [ ] **Step 3: Implement.** Mirror the Python logic; where it is ambiguous, keep the Python behaviour.
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP vet_domains (server-side vetting checks)`.

### Task 9: `import_similarweb`

**Files:**
- Modify: `src/lib/mcp/tools/domains.ts`
- Test: `src/lib/mcp/__tests__/import-similarweb.test.ts`

**Interfaces:**
- **`import_similarweb`** (editor, 10/min)
  - Input `{ csv: string }`, at most 1 MB.
  - Calls `parseSimilarwebCsv` → `matchSimilarwebRows(rows, getDashboardIndex().sites, now)` → `upsertSimilarwebStatuses(statuses)`.
  - Returns `{ updated, ignored, rejected, unknown }`. Missing columns → `UserError` naming them.

- [ ] **Step 1: Write failing tests.**
  - A valid CSV → `upsertSimilarwebStatuses` called with the matched statuses.
  - Missing columns → `UserError`.
  - An unknown domain → listed in `unknown`, without failing.
- [ ] **Step 2: Run to see them fail, then implement, then run to see them pass.**
- [ ] **Step 3: Commit** — `feat(dashboard): MCP import_similarweb`.

### Task 10: `build_backlink_redirects`

**Files:**
- Create: `src/lib/backlinks/{filter,match,csv,build}.ts`
- Modify: `src/lib/mcp/tools/domains.ts`
- Test: `src/lib/backlinks/__tests__/*.test.ts`, `src/lib/mcp/__tests__/backlinks.test.ts`

**Interfaces:**
- `filterJunk(urls: Array<{ url: string; ref_domains: number }>): { keep, dropped: Array<{ url, reason }> }`. It drops:
  - `ref_domains` of 0;
  - `?s=` searches;
  - query-string or tracking URLs (`utm_`, `nomobile`, `COLLCC`);
  - images (`.jpg .jpeg .png .gif .webp .svg .ico`);
  - `robots.txt`, `wp-login.php`, `feed/`.
- `pickTarget(oldPath: string, site: { articles: Array<{ slug, title, topics }>, topics: string[] }): { to: string; match: "article"|"topic"|"legal"|"home"; score: number }`.
  - It uses token overlap between the old path/slug words and article titles/slugs (a Jaccard score ≥ 0.25 wins the best article).
  - Otherwise it tries topic names (≥ 0.34 → `/category/<topicSlug>`).
  - Then legal/contact words → `/terms` or `/contact`.
  - Otherwise `/`.
  - It is deterministic, with no AI. *(Plan's call: reproducible, cheap and testable. The spec's "AI chooses" is deferred.)*
- `toCloudflareCsv(rows: Array<{ host, from, to }>): string`. Exactly the Global Constraints format.
- **`build_backlink_redirects`** (editor, 5/min) runs as a job.
  - Input `{ sites: Array<{ site: string; old_urls?: Array<{ url: string; ref_domains: number }> }> }`.
  - With no `old_urls`, it falls back to the Wayback URL list and marks "weaker: no backlink data".
  - **Steps per site:**
    1. `filterJunk`.
    2. Check each source on `https://<custom_domain><path>`. Only a 404 is kept; anything else goes to "left alone: real page".
    3. `pickTarget`.
    4. Verify each target returns 200; drop any that don't.
  - Job result: `{ review: [{ host, from, to, match, ref_domains }], left_as_404: [{ url, reason }], csv }`.

- [ ] **Step 1: Write failing tests:**
  - `filterJunk` on the December junk examples;
  - `pickTarget` maps `/recipes/birria-tacos` to a birria article, `/agency` → home, `/legal-notice` → `/terms`;
  - `toCloudflareCsv`:
    - `comebackradio.com/home` → both `/home` and `/home/` lines, exactly `comebackradio.com/home,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE`;
    - a `.pdf` path → one line;
    - `&` → `%26`;
  - the job:
    - a source that returns 200 → left alone;
    - a target returning 404 → dropped;
    - the CSV contains only kept rows.
- [ ] **Step 2: Run to see them fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and typecheck.** Expected PASS.
- [ ] **Step 5: Commit** — `feat(dashboard): MCP build_backlink_redirects (Cloudflare CSV)`.

### Task 11: Skills, guide and runbook

**Files (repo root):**
- Create: `tools/skills/new-site/SKILL.md`
- Create: `tools/skills/domain-vetting/`, the existing skill copied in, then updated
- Modify: `services/dashboard/public/guide/31-site-platform-mcp.md`, `docs/runbooks/new-sites.md`

- [ ] **Step 1: The `new-site` skill.** Plain language. It:
  1. agrees category and topics with the person (`suggest_topics`);
  2. runs `launch_site`, or the tools step by step;
  3. handles the dedicated-article stop by proposing subjects in chat and calling `generate_dedicated_article`;
  4. creates the GA4 property **in the browser**, exactly per runbook §3 step 3 (the Cowork steps), and passes the G- id;
  5. confirms before attach and go-live;
  6. after going live reads Majestic Top Pages (Historic) in the browser and calls `build_backlink_redirects`, then saves the CSV for the person, never to Slack;
  7. follows the Slack post rules.
- [ ] **Step 2: The `domain-vetting` skill.** Keep the ExpiredDomains and Majestic browser rules as they are. When the MCP is connected, call `vet_domains` with the Majestic data instead of the Python script; otherwise fall back to the script.
- [ ] **Step 3: Guide 31.** Add a section for each new tool: what it does, and which ones ask for confirmation.
- [ ] **Step 4: Runbook.** Add "With the MCP" notes in §3–§4 pointing to the tools.
- [ ] **Step 5: Commit** — `docs: new-site skill, vetting skill via MCP, guide and runbook for Phase 2`.

### Task 12: Local verification and rollout (each step needs Asaf's go-ahead)

- [ ] **Step 1: Local test with Claude Code** against `grid dev`, using a personal token:
  - `suggest_topics` for a test vertical;
  - `create_site` on a throwaway slug, then `get_job` until done;
  - `update_site` (GA, ready, header);
  - `pending_changes`;
  - `publish_live` dry run (checks shown);
  - `vet_domains` on two known domains;
  - `build_backlink_redirects` on one live site with 3 sample URLs;
  - `import_similarweb` with a two-row CSV;
  - then delete the throwaway site through the dashboard's soft delete.
- [ ] **Step 2: Production, after Asaf's OK.**
  1. PR, then merge, then `grid plug`.
  2. Run the read checks.
  3. The first real launch: the next batch of domains, run through `launch_site` with Asaf watching.
