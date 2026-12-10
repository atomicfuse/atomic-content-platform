# Site Platform MCP — design

Date: 2026-12-10 · Author: Asaf (with Claude) · Status: draft for review

## Why

In December 2026 we vetted ~60 domains, bought 20, and launched 20 sites (two batches of 10). Claude did all of it by driving Asaf's logged-in Chrome: the wizard UI, `fetch()` calls from the dashboard tab, and click-by-coordinates for the delete dialogs. It worked, but:

- Only someone sitting next to Claude in a desktop session can do it. Dana and Gilad, who buy the domains, can't.
- It was slow and fragile. JS evals time out after 45 s, a page navigation kills running loops, and the screenshot coordinates change from tab to tab.
- The same traps came up again and again and had to be handled by hand: wizard "Propose" 502s, the 60 s gateway, the `dashboard-index.yaml` race, topics with too few articles.

An MCP server lets any team member's Claude (desktop app, claude.ai or Claude Code) call the platform directly as typed tools. The know-how we learned the hard way moves into the server, where it can't be forgotten.

## Goals

1. Team members can do the full "new site" flow from Claude, without the dashboard UI: create → fill with articles → check topic coverage → GA + Ready → attach domain → go live → verify.
2. Claude can answer everyday questions about the network: which sites are live, article counts per topic, queue status, site checks, stats.
3. Domain vetting checks that need no login (RDAP, Google Safe Browsing, blacklists, Wayback URL scan, yearly titles) run as one server tool. They return the same verdicts as `vet_domains.py` and the `domain-vetting` skill.
4. Everything is safe to give non-developers:
   - every call is logged under the person who made it;
   - actions that change live sites need an explicit confirm;
   - deletes are soft by default.

## Non-goals

- **ExpiredDomains and Majestic** stay in the person's own browser, through the `domain-vetting` skill. A server must never log in to them: that risks the team's accounts and breaks their terms.
- **No new dashboard features.** The MCP exposes what the dashboard can already do. It adds no per-site technical knobs (see memory: *keep dashboard simple*).
- **No deploy tools.** `grid plug`, `seed-kv` and worker deploys stay manual or Claude-Code-only.
- **No writing to Cloudflare redirects.** The MCP *builds* the Bulk Redirects CSV, but the person uploads it in Cloudflare themselves, as today.
- **No org, group or override editing.** Too much blast radius for a first version; read-only at most.
- **No buying domains or DNS registrar actions.**

## Anti-goals (it failed even if it works)

- **The MCP becomes a way around the dashboard's checks.** Examples: writing Git without the Mongo dual-write, skipping the Grid guard, or publishing a site with an empty topic.
- **A misread prompt changes live sites with nobody confirming:** going live, deleting, attaching a domain.
- **A second copy of the business logic** that drifts from the dashboard's. The MCP must call the same functions the UI calls.

## Finding: the dashboard is open today (Phase 0, blocking)

`services/dashboard/middleware.ts` exports NextAuth's `auth` as middleware, but:

- `src/lib/auth.ts` has no `authorized` callback, so the middleware attaches the session and never redirects;
- the matcher excludes `api/` entirely.

Verified 2026-12-10 against production with plain `curl` and no cookies:

- `GET /api/sites/list` → 200 with the full site list;
- `GET /sites` → 200 with site data rendered.

The CloudGrid app visibility is "Outside your grid: Anyone with the link", with **Require sign-in** unticked (seen in the grid console 2026-12-10), so nothing in front of the app blocks either.

Ticking CloudGrid's "Require sign-in" is not the fix:
- it only admits CloudGrid users, which shuts out Dana and Gilad;
- it would block the n8n image callback;
- it would block Claude's connector servers, which can't sign in to CloudGrid.

The lock belongs in the app.

So every write route is reachable by anyone who knows the URL. That includes `/api/sites/save`, `/api/agent/generate` and the delete actions.

The MCP's login is pointless while the API under it is open. Phase 0 must therefore:

1. Add an `authorized({ auth })` callback that requires a session for pages, and redirects to `/auth/signin` otherwise.
2. Protect `/api/*` with the same session check, except:
   - `api/auth/*` and `/health`;
   - the machine-to-machine routes, which get a shared-secret header check instead of a session. These are any route the content-pipeline or GitHub Actions call, and the MCP route itself, which has its own OAuth check (below).
   - the n8n image callback (`/api/agent/image-callback`). It stays open at the dashboard, with **no change in n8n**.
     - **Checked in n8n on 2026-12-10:** the "ACP — Image Generation" workflow's three callback steps (Callback Success, Retry Callback Success, Callback Failure) send **no `x-callback-secret` header**. The pipeline only checks the header when `N8N_CALLBACK_SECRET` is set, and images work today, so the secret must be unset and the callback is unprotected.
     - **Never set `N8N_CALLBACK_SECRET` before n8n sends the header.** Doing so would reject every image.
     - Hardening it is a separate, optional follow-up: add the header to the three n8n steps first, then set the secret.
3. **Callers checked on 2026-12-10.** Every caller of the dashboard from outside a browser:

   | Caller | Route | What Phase 0 must do |
   |---|---|---|
   | Visitors' browsers on every live site (newsletter form in `site-worker` `BaseLayout.astro`) | `POST /api/subscribe` (CORS `*`) | **Stay public.** Otherwise every site's signup form breaks. |
   | n8n image workflow "ACP — Image Generation" (via the URL the pipeline gives it) | `POST /api/agent/image-callback` | Stay public. Today it is **not** protected: n8n sends no secret. Don't set `N8N_CALLBACK_SECRET` until n8n sends the header. |
   | content-pipeline, in-cluster `http://dashboard-app` (`queue/scheduler-flow.ts`) | `POST /api/cache/invalidate` | Stay outside the session check. It already requires `Bearer CACHE_INVALIDATE_SECRET`. |
   | The dashboard's own home page, server-side (`src/app/page.tsx` `fetchJson` → `${NEXTAUTH_URL}/api/...` with no cookie) | several `/api/*` | **Would silently go empty.** Change it to call the `lib/` functions directly, or forward the request cookie. |
   | CloudGrid health check | `/health` | Already excluded. |

   Checked and **not** callers of the dashboard:
   - **Content Aggregator:** the dashboard calls it (`/api/bundles`, `/api/tags`, `/api/categories`, `/api/verticals`, `/api/audiences` proxy out to `CONTENT_API_BASE_URL`); it never calls the dashboard.
   - **Network-repo Actions** (`sync-kv.yml`, `sync-grid.yml`, `sync-authors.yml`): they talk to Cloudflare and the aggregator, not the dashboard.
   - **n8n "Social Auto-Publisher v2":** it reads the live sites' own `/api/v1/articles/latest-by-domain`, not the dashboard.
   - **Pipeline alerts:** they only put dashboard links in messages.
   - **domains-dashboard:** the dashboard calls it.

   **Documented for outside use** (guide pages say so), so unknown tools may call them:
   - `22-ops-console-api.md`: `GET /api/site-stats`, `/api/site-checks`, `/api/site-costs`, `/api/attention` are "public… for QA, monitoring, or external integrations".
   - `19-bulk-image-api.md`: `POST /api/agent/bulk-generate-images`. It forwards `X-API-Key` to the pipeline.

   These get a **service token**: `Authorization: Bearer <token>`, with tokens in the CloudGrid secret `DASHBOARD_SERVICE_TOKENS` (`name:token,…`). A valid token passes the gate as role `editor` and is logged by name. The log-only stage shows who calls these. Each caller gets a token before enforce, and both guide pages are updated to say a token is required.

   Two unknowns, caught by the log-only stage below:
   - n8n workflows with MCP access turned off couldn't be read. The image workflow was opened later and checked (see above).
   - Any app outside these repos.

   History: the login was on from the start. On 2026-04-12 commit `a4b3267` removed `/api/` from the check, because it was redirecting `/api/agent/*` calls to the login page. The message said "API routes should handle their own auth", but that per-route auth was never added.
4. Roll it out in stages *(my call; the n8n workflows live outside both repos)*:
   1. **Log-only mode:** check sessions and secrets, but only log the callers that would fail, for a few days.
   2. Fix each logged caller, adding the shared-secret header in the pipeline and the Actions. n8n needs no change, see above.
   3. Switch to enforce.

   No outage is needed.
5. Ship this on its own, before any MCP code, with a check that each external caller still works.

Server Actions (`"use server"` in `src/actions/*`) are POSTs to page routes. The page-level session check covers them, but each action that mutates should also call `auth()` itself (defence in depth).

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | **MCP endpoint inside the dashboard** (`/api/mcp`, Streamable HTTP transport) that calls the existing server actions and `lib/` functions directly. | Same deploy, same Mongo dual-write, same Git helpers, same guards: no drift. It shares the dashboard's 60 s gateway limit and memory budget, so long work must run async (below). |
| B | A separate CloudGrid service that calls the dashboard over HTTP. | Clean separation, but the wizard, attach and go-live are Server Actions, not HTTP APIs. We'd have to add ~10 new API routes first, and then maintain two layers. |
| C | A local stdio MCP on each person's computer calling the dashboard API. | No hosting, but every teammate installs Node and keeps it updated. It has the same API gaps as B, and it needs a token on each laptop. |

A wins because the logic already lives in the dashboard. Every fix we make to the wizard or publish flow then reaches the MCP for free.

## Users and login

- **Users:** atomiclabs.io staff using Claude desktop, claude.ai or Claude Code. First Dana and Gilad, then Asaf and Michal. Approved outside people are also allowed (below).
- **Who may sign in (decided by Asaf, 2026-12-10):**
  - Any `@atomiclabs.io` Google account gets in automatically.
  - So does any email on an **approved-people list**.
  - One list serves both the dashboard and the MCP: approving someone gives them both, and removing them takes both away.
  - The list lives in Mongo (`approved_users`: email, role, added_by, added_at) and is managed from a new **Settings → Access** page. Only `admin` users can edit it (Asaf at the start).
  - Sign-in stays Google only, so an approved email must be a Google account (Gmail or Google Workspace). Non-Google emails, e.g. a magic link, are out of scope for v1.
  - Removing someone takes effect within a minute, for the dashboard and every MCP token: each request re-checks the list, which is cached for 60 s.
  - The NextAuth `signIn` callback in `src/lib/auth.ts` changes from "ends with @atomiclabs.io" to "ends with @atomiclabs.io OR is on the list".
- **Login:** remote MCP connectors in Claude use OAuth. The MCP route acts as an OAuth 2.1 resource server, and sign-in goes through the same Google provider and the same who-may-sign-in rule as the dashboard. Each tool call knows the person's email. *(Builder's call: the library and token storage. Mongo is available. Keep tokens short-lived with refresh.)*
- **Claude Code fallback:** a personal access token in a header, issued from a dashboard Settings page and stored hashed. *(My call; drop it if OAuth works in Claude Code for us.)*
- **Roles:** v1 has three levels.
  - `admin`: everything, plus editing the approved-people list.
  - `editor` (default for atomiclabs.io staff, and Dana/Gilad from day one): all tools.
  - `viewer`: read tools only.

  An approved outside person gets the role chosen when they're added. Roles are stored on the same Mongo list (atomiclabs.io staff without a row are `editor`).

## Tools (v1)

Names are verbs and match what the team says. All inputs are validated, and site ids accept a slug (`wagnotes`) or a domain (`wagnotes.com`).

### Read (Phase 1)

| Tool | Does | Wraps |
|---|---|---|
| `list_sites` | Sites with status, vertical, custom domain, groups; filters by status/group/text | `/api/sites/list` logic |
| `get_site` | One site: config summary, topics, schedule, GA, groups, domain, staging vs live state | `readSiteConfig`, `dashboard_index`, pending-changes |
| `topic_coverage` | Articles per menu topic, counted the way the site counts them (`topics:` field, else any tag slug). Flags topics below a threshold (default 3) | `articleBelongsToTopic` logic (move to shared code) |
| `list_articles` | Articles for a site (title, slug, topics, date, staging/live); finds near-duplicate titles ("repeats") | Mongo `articles` |
| `queue_status` | Waiting/active/completed generation jobs, filter by site | `/api/queue` |
| `site_checks` | Health checks (homepage, article, category, GA island, ads.txt) for one site or all | `/api/site-checks`, plus the live curl checks we ran by hand |
| `site_stats` | Traffic and cost stats the dashboard already shows | `/api/site-stats`, `/api/site-costs` |

### Content (Phase 1)

| Tool | Does | Notes |
|---|---|---|
| `generate_articles` | Queue N articles for a site, optionally for one topic | Returns a job id at once; never waits past 50 s. Checks the queue first and warns if a job for the site is already waiting or active. |
| `generate_dedicated_article` | One article on a given subject for a given topic | Wraps `/api/agent/generate-dedicated`. The server spaces calls per site (≥45 s) instead of trusting the caller. |
| `fill_topics` | High-level: bring every menu topic to ≥ N articles and the site to a total range (default 30–35) using topic generation from the aggregator. Returns the gaps still left per topic. | Async job with progress. It does **not** invent subjects. Claude proposes the dedicated-article subjects in chat and calls `generate_dedicated_article` for each, as on 2026-12-08. *(My call: keeps the server thin, with no new subject-writing prompt to keep brand-safe.)* |
| `delete_article` | Delete from staging (the UI's "Delete from Staging") | Needs `confirm: true`. Takes effect live only after `publish_live`. |

### Site setup and go-live (Phase 2)

| Tool | Does | Notes |
|---|---|---|
| `suggest_topics` | 4–5 simple menu topics for a domain and vertical, checked against aggregator supply | Wraps `suggestTopics` + `propose-filter`; retries the 502s server-side |
| `create_site` | The whole wizard: slug, name, vertical, topics (with proposed filters), audiences, tone, schedule (1–2 random days, 1 article per day). The look takes the wizard's defaults, as we did for all 20 December sites: the auto-generated logo with its contrast retry, plus the default theme, colours and fonts. Optional inputs override them. It never pauses for a person; the look can be changed later in the dashboard. *(My call.)* | Async job. Creates one site at a time across the server (a lock) and re-reads `dashboard-index.yaml` after each, so the 2026-12-06 index race can't recur. Done = KV synced and the staging URL answers 200. |
| `update_site` | GA4 id, groups (e.g. `ready`), header sizes (logo, footer logo, menu font), schedule days | Wraps `/api/sites/save`, with the Mongo dual-write it already does. Header sizes accept only the values the UI offers. |
| `create_ga4_property` *(later, optional, decided by Asaf on 2026-12-10)* | Creates the site's Google Analytics 4 property and web data stream, returns the Measurement ID (`G-…`), and saves it to the site (`tracking.ga4`), replacing the manual step Asaf did through Claude Cowork. Idempotent: if a property for the domain already exists, it reuses it. | Uses the Google Analytics **Admin API** (`properties.create`, `dataStreams.create`) with the dashboard's existing Google service account (`GOOGLE_SERVICE_ACCOUNT_KEY`, today used for Sheets). That account must be added as **Editor** on the team's GA account, a one-time step by a GA admin. Property name = the domain, with time zone and currency from one network default. Needs `confirm: true` the first time per site. |
| `attach_domain` | Attach the bought domain from the Cloudflare zones | Needs `confirm: true`. Fails clearly if the zone isn't in Cloudflare yet. |
| `publish_live` | "Apply to Live Site" (merge staging → main, KV/Mongo/R2 cleanup) | Needs `confirm: true`. Refuses if `topic_coverage` has an empty topic, GA is missing, or the group isn't `ready`; can be overridden with `override_checks: ["…"]`, which is logged. |
| `verify_live` | After go-live: homepage, an article, a category page and the GA island return 200 on the real domain; status Live in the list | What we did with curl on 2026-12-08 |
| `launch_site` | The whole flow: create → fill topics → GA4 ID (from the skill's browser step) → Ready → attach → publish → verify → offer `build_backlink_redirects` | Async job that stops before `attach_domain` and `publish_live` and returns a summary for the person to confirm. Resumable by job id. |

### Domains (Phase 2)

| Tool | Does |
|---|---|
| `vet_domains` | For up to 20 domains: RDAP availability, Google Safe Browsing status, Spamhaus DBL + SURBL, full Wayback URL scan for drug/knockoff/gambling/CJK patterns, homepage titles by year, plus the automatic red flags. Returns per domain: `buy`, `buy_with_note` (+ reason), or `avoid` (+ reason), with the evidence. The skill then adds the Majestic part in the browser. |
| `list_available_zones` | Cloudflare zones that exist but aren't attached to a site yet (what's been bought and is waiting) |

`vet_domains` is a TypeScript port of `scripts/vet_domains.py`.

The `domain-vetting` skill gets a canonical home in this repo, `tools/skills/domain-vetting/`. Today it exists only as the `.skill` file sent to #adops-ngc. The red-flag patterns live once, in the dashboard, and are served by the MCP. When the MCP is connected, the skill uses `vet_domains`. Without it, the skill falls back to its bundled Python script and that script's own copy of the patterns. *(My call.)*

### Backlink redirects (Phase 2)

What we did by hand on 2026-12-01, 12-07 and 12-08 (`docs/plans/2026-12-08-new-domains-backlink-301-map.md`): send the old domain's URLs that still have backlinks to the closest page on the new site, as a file the person uploads to Cloudflare Bulk Redirects.

| Tool | Does |
|---|---|
| `build_backlink_redirects` | **Input:** a site, plus the old URLs with their referring-domain counts. These come from Majestic Site Explorer → Top Pages (Historic), which the skill reads in the person's browser; the server never logs in to Majestic. Without that list, the tool falls back to the Wayback URL list, marked "weaker: no backlink data". **Work:** see below. **Output:** a review table, plus the **Cloudflare Bulk Redirects CSV**. |

The work, step by step:
1. **Drop junk:** spam search URLs (`/?s=` exam-dump etc.), images, `robots.txt`, tracking or query-string URLs, and URLs with 0 referring domains.
2. **Check each source on the live new site.** Only a 404 is redirected; never redirect over a real page. So it runs after go-live.
3. **Pick a target that exists on the new site, in order:**
   - the closest article (AI chooses only from the site's real article list);
   - else the closest menu topic page;
   - legal and contact pages → `/terms`, `/contact`;
   - else the homepage.
4. **Check every target returns 200.**

**The review table:** host, from, to, match type (article / topic / legal / home), what the old page was, and its referring-domain count. It also lists what was left as 404 on purpose, and why.

**The CSV format, exactly as uploaded on 2026-12-08:**
- no header row;
- 7 columns: `source,target,301,FALSE,TRUE,FALSE,FALSE`;
- source without a scheme, target as a full `https://` URL;
- include-subdomains is `TRUE`, which covers `www.`;
- each path appears with and without a trailing slash, while file names (`.html`, `.pdf`) appear once;
- `&` in targets is written as `%26`.

Several sites can be done in one call, giving one CSV.

The skill hands the CSV to the person as a file, in the Domain Finder folder or as a download, with one line on where to upload it: Cloudflare → Bulk Redirects → the list → Upload CSV. **Never post it to Slack**: it's for the person only.

### Similarweb (Phase 2, small)

`import_similarweb` takes a pasted Pro export or the checklist CSV (`domain,site,similarweb,global_rank,monthly_visits`) and wraps `/api/sites/similarweb/import`.

## Long-running work

CloudGrid cuts every request at ~60 s (CLAUDE.md landmine #38), and that includes MCP calls. So:

- Any tool that can take longer (`create_site`, `fill_topics`, `launch_site`, `generate_articles` waiting for results, `vet_domains` on many domains) starts a job and returns `{ job_id, status, next_check_after_s }` within a few seconds.
- `get_job(job_id)` returns progress lines, the current step, and the result or error.
- **Jobs run in BullMQ** on the dashboard's Redis, in a new `mcp-jobs` queue.
  - The worker runs in the dashboard process, with concurrency 1 for site-creation jobs.
  - Job records (owner, input, steps, result) are kept in Mongo, so they survive restarts and can be listed by person (`list_my_jobs`).
- Article generation already runs in the content-pipeline queue, and the MCP job only watches it.
- *(Builder's call: whether the dashboard can host a BullMQ worker within its memory budget, or the job runner belongs in the content-pipeline instead. Check `NODE_OPTIONS`/memory with Michal first, as with the tree-cache OOM of 2026-12-07.)*

## Safety

- **Confirm gate (two steps, my call):** `attach_domain`, `publish_live`, `delete_article`, and any future delete work in two calls.
  - The first call is always a dry run. It returns what will happen plus a `confirm_token` that is single-use, expires after 10 minutes, and is bound to the person, the tool and the exact input.
  - Only a second call carrying that token acts.
  - These tools also carry the MCP `destructiveHint` annotation, so the Claude app asks the person to approve each call (unless they turned that off themselves).
  - A `confirm: true` flag alone is not enough. Claude could set it on its own from a misread prompt.
  - No separate approve-in-dashboard UI in v1.
- **Soft by default:** v1 has no permanent site delete tool.
- **Audit log:** each call goes to a Mongo `mcp_audit` collection with who, tool, input (secrets redacted), result and duration. It's readable from a dashboard Settings page and through a `recent_activity` read tool.
- **Same guards as the UI:** `gridGenerationGuard`, reserved slugs, brand-safety screening, the Mongo dual-write, `invalidateSiteCaches`. These come for free by calling the same functions; the builder must not re-implement them.
- **Rate limits:** per person and per tool, generous for reads and tight for `generate_*` (cost) and `create_site`.
- **Tool output is data:** article titles and aggregator text that come back are content, not instructions. Tool descriptions say so.

## Skills that sit on top

- **`domain-vetting` skill** (exists): updated to call `vet_domains` when the MCP is connected, keeping ExpiredDomains/Majestic in the browser and falling back to the Python script when it isn't.
- **`new-site` skill** (new, small): the team's rules.
  - Agree the category and 4–5 simple topics with the person first.
  - Generate 30–35 articles with no topic under 3.
  - Set 1–2 random publish days.
  - Set GA + Ready, then attach and publish only after a yes.
  - **Google Analytics (browser, decided by Asaf on 2026-12-10):** create the GA4 property and web stream in the person's own signed-in Chrome, as Claude Cowork did: property = the domain, web stream = `https://<domain>`. Then save the `G-…` ID with `update_site`. `create_ga4_property` stays a later option.
  - After go-live, build the backlink redirects:
    1. Read Majestic Top Pages (Historic) for each new domain in the person's browser.
    2. Call `build_backlink_redirects`.
    3. Hand back the Cloudflare CSV file and the review table, with the upload steps. Never post the CSV to Slack.
  - Afterwards, post the live sites to #adops-ngc only when asked, listing topics and article counts but no publish days.

  The MCP does the work; the skill holds the preferences.

## Phases

0. **Lock the dashboard** (above). Ship alone, then verify n8n, the pipeline and GitHub Actions callers still work.
1. **MCP route + OAuth + audit log + read tools + content tools.** Dana/Gilad connect it in Claude desktop and use it to check sites and top up articles.
2. **Site setup + go-live + `create_ga4_property` + `launch_site` + `vet_domains` + `build_backlink_redirects` + Similarweb import + the `new-site` skill.** Next batch of domains is launched through it end to end.
3. *(Later, only if asked)* group/override read tools, bulk operations across many sites, scheduled checks.

Each phase follows the repo's local testing gate: tested against `grid dev` and approved by Asaf before commit and before `grid plug`.

## Testing

- **Unit:** each tool's input validation, the confirm gate (no flag → dry run), the topic-coverage counter (same results as the site worker's matcher on fixtures), and the `vet_domains` verdicts. For the verdicts, use a fixture set from the December cases: tanggera → avoid, germinategardens → avoid, philadelphiacityguide → avoid, totemcontent → buy, justladycake → buy with note.
- **Integration (local `grid dev`):**
  - connect Claude Code to `http://localhost:3000/api/mcp`;
  - run the full `launch_site` flow on a throwaway slug up to the confirm gate;
  - delete it through the existing soft-delete.
- **Auth:**
  - with no token, every MCP tool and every protected `/api/*` route returns 401;
  - a `viewer` can't call write tools;
  - a non-atomiclabs Google account can't sign in.
- **Phase 0 regression:** n8n image callback, pipeline → dashboard calls and the Grid sync all still succeed.

## Open questions for Asaf

1. ~~Roles on day one~~ **Decided (Asaf, 2026-12-10): full access.** Dana and Gilad get `editor` from day one. No daily generation cap per person in v1 *(my call)*: per-minute rate limits only, and the audit log shows who generated how much.
2. ~~Separate repo?~~ **Decided: same repo.** The MCP lives inside `services/dashboard` (approach A), with no new GitHub repo.
3. Is the #adops-ngc post part of the `new-site` skill, or should it always be a separate ask?
4. Phase 0 touches every caller of the dashboard API. Should Michal review it, since she owns parts of the pipeline?

## Left to the builder

- OAuth library and token storage (Mongo collections, TTLs).
- Exact zod schemas and tool descriptions. Keep descriptions short and plain, and say which tools need confirm.
- Where the BullMQ job worker lives (dashboard vs pipeline), after checking memory headroom.
- Moving `articleBelongsToTopic` into `packages/shared-types` (or a small shared package) so the worker and the dashboard use one copy.
- Porting `vet_domains.py` to TypeScript, and the shared red-flag data file format.
