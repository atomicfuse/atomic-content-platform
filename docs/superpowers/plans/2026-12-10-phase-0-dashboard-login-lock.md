# Phase 0 — Dashboard Login Lock + Approved People Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every dashboard page and `/api/*` route requires a signed-in, approved person (or a service token). A few machine routes stay public. An admin manages an approved-people list from Settings → Access.

**Architecture:**
- **One gate:** a single Node-runtime Next.js middleware (Next 15.5) decides allow / log / block for every request.
- **One rule** for who may enter, in `lib/access.ts`: `@atomiclabs.io` → editor; a Mongo `approved_users` row overrides it; env bootstrap admins.
- **Shared by everything:** the NextAuth `signIn` callback, the middleware and server actions all use that rule.
- **Staged rollout:** `AUTH_GATE_MODE=log` first (log who would be blocked), then `enforce`.

**Tech Stack:** Next.js 15.5 App Router, next-auth 5.0.0-beta.30 (Google), MongoDB driver 7, Vitest 3 (jsdom), TypeScript strict.

**Spec:** `docs/superpowers/specs/2026-12-10-site-platform-mcp-design.md` (sections "Finding: the dashboard is open today (Phase 0, blocking)" and "Users and login").

## Global Constraints

- TypeScript strict, no `any`, explicit return types. React components return `React.ReactElement` (CLAUDE.md).
- Work on `asaf-dev`, never `main`; stage specific files, never `git add -A`.
- Commit messages are conventional and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Testing gate:** nothing is pushed, plugged or deployed until Asaf has tested locally under `grid dev` and approved. **Never run `grid plug` without asking.**
- **Roles:** `"admin" | "editor" | "viewer"`. `@atomiclabs.io` without a list row → `editor`. A list row's role wins. An email in env `DASHBOARD_ADMIN_EMAILS` (comma list) → `admin`.
- **Sign-in is Google only.** Emails are compared trimmed and lowercased.
- **Test emails:** use placeholder addresses only (`staff@atomiclabs.io`, `friend@gmail.com`, `boss@example.com`), never real people's.
- **Public paths (never gated):**
  - `/api/auth/*`, `/auth/*`, `/health`
  - `/api/subscribe` (all methods, including `OPTIONS`)
  - `/api/agent/image-callback`, `/api/cache/invalidate`
  - `/_next/static/*`, `/_next/image/*`, `/favicon.ico`, `/guide/*.md` static files
- **Gate modes** (env `AUTH_GATE_MODE`): `off` | `log` | `enforce`. Default when unset: `log`.
- **Service tokens:** env `DASHBOARD_SERVICE_TOKENS` = `name:token,name2:token2`. `Authorization: Bearer <token>` passes as `editor`, and the log shows `service:<name>`.
- **Revocation latency:** the approved-list cache TTL is 60 s, and writes clear it at once on the same instance. *(Spec said "next request"; 60 s is the plan's call, needed for a per-request cost of zero.)*
- **Log line format:** `[auth-gate] <would-block|blocked> <METHOD> <path> who=<email|service:name|anon> ua=<first 60 chars>`.

## Login Safety (Asaf's top worry: nobody blocked by mistake)

These bind every task that touches the gate:

1. **Fail open on gate errors.** If anything in the middleware throws, the request is **allowed**, in every mode, and logged as `[auth-gate] error <METHOD> <path> <message>`. Examples: `auth()` rejects, `resolveAccess` rejects, a bad cookie. A bug in the gate must never lock people out; the cost is a short open window, which is exactly today's state.
2. **Who-would-be-blocked report.** Every `log-allow` and `block-*` decision is recorded in Mongo `auth_gate_events`:
   - fields: who, method, path, user agent, first_seen, last_seen, count;
   - one doc per who + path + day, upserted fire-and-forget with no `await` in the request path;
   - TTL 30 days.

   So are successful sign-ins (`signed_in`, written from the `signIn` callback). Settings → Access shows this report, so Asaf sees who *would* be blocked before anything is enforced. A signed-in person who isn't approved gets an **Approve** button.
3. **Pause switch.**
   - Settings → Access has a "Pause login lock" toggle (admins only). It writes `auth_gate_settings { paused: boolean, by, at }` in Mongo, which the gate reads with a 30 s cache.
   - While paused, `enforce` behaves like `log`. That's an instant undo without a deploy.
   - The deeper undo is `AUTH_GATE_MODE=off` plus a restart. Both are written in guide page 30.
4. **Clear message for people who aren't approved.** The sign-in error page says the account isn't approved and to ask an admin, and their attempt appears in the report with the Approve button.
5. **Enforce only on evidence.** Enforce only after 3 days of log mode with zero would-block events from real people and real callers. Browsers that simply weren't signed in yet don't count once those people have signed in once (the report shows `signed_in`).

## Review Focus

1. **Mixed-case or padded email** (`" Staff@AtomicLabs.IO "`) must resolve the same as `staff@atomiclabs.io` → test in Task 1.
2. **Look-alike domains** (`x@atomiclabs.io.evil.com`, `x@evilatomiclabs.io`) must be denied → test in Task 1.
3. **Mongo unreachable:** `@atomiclabs.io` staff still get in as `editor` and bootstrap admins as `admin`; list-only people are denied. No 500 on every page → test in Task 1.
4. **CORS preflight** `OPTIONS /api/subscribe` with no cookie in enforce mode must still pass → test in Task 3.
5. **Admin lockout:** removing yourself, or removing or downgrading the last admin, is refused → test in Task 6.

---

## File Structure

All paths are relative to `services/dashboard/`.

| File | Responsibility |
|---|---|
| `src/lib/access.ts` (create) | `Role`, `normalizeEmail`, `resolveAccess`, `roleAtLeast`, `requireRole` |
| `src/lib/db/approved-users.ts` (create) | Mongo CRUD for `approved_users` + 60 s cache |
| `src/lib/db/collections.ts` (modify) | add `approvedUsers` name + unique index on `email` |
| `src/lib/auth-gate.ts` (create) | pure `gateMode`, `isPublicPath`, `parseServiceTokens`, `decideGate` |
| `middleware.ts` (modify) | Node runtime; wires `auth()` + `resolveAccess` + `decideGate` |
| `src/lib/auth.ts` (modify) | `signIn` uses `resolveAccess`; JWT/session carry `role` |
| `src/types/next-auth.d.ts` (create) | module augmentation for `role` |
| `src/lib/internal-fetch.ts` (create) | server-side fetch of own `/api/*` forwarding the cookie |
| `src/app/page.tsx` (modify) | use `internalFetchJson` |
| `src/app/api/settings/access/route.ts` (create) | GET/POST/DELETE the list (admin only) |
| `src/app/settings/access/page.tsx` (create) | Access UI |
| `src/app/settings/layout.tsx` (modify) | add "Access" tab |
| `src/actions/*.ts` (modify) | `await requireRole(...)` at the top of each exported action |
| `src/app/auth/signin/page.tsx`, `src/app/auth/error/page.tsx` (modify) | wording: Google account; "not approved" message |
| `public/guide/30-access.md` (create) + `src/app/guide/page.tsx` (modify) | in-app guide page |
| `public/guide/19-bulk-image-api.md`, `public/guide/22-ops-console-api.md` (modify) | say a service token is required |

---

### Task 1: Access rule + approved-users store

**Files:**
- Create: `src/lib/access.ts`, `src/lib/db/approved-users.ts`
- Modify: `src/lib/db/collections.ts`
- Test: `src/lib/__tests__/access.test.ts`, `src/lib/db/__tests__/approved-users.test.ts`

**Interfaces:**
- Produces:
  - `type Role = "admin" | "editor" | "viewer"`
  - `interface ApprovedUser { email: string; role: Role; added_by: string; added_at: Date }`
  - `getApprovedUser(email: string): Promise<ApprovedUser | null>`
  - `listApprovedUsers(): Promise<ApprovedUser[]>`
  - `upsertApprovedUser(email: string, role: Role, addedBy: string): Promise<void>`
  - `removeApprovedUser(email: string): Promise<void>`
  - `clearApprovedUsersCache(): void`
  - `normalizeEmail(email: string): string` (trim + lowercase)
  - `resolveAccess(email: string | null | undefined): Promise<{ allowed: boolean; role: Role | null; source: "list" | "domain" | "bootstrap" | "none" }>`
  - `roleAtLeast(role: Role, min: Role): boolean` (admin > editor > viewer)

- [ ] **Step 1: Write failing tests** in `src/lib/__tests__/access.test.ts`. Mock `../db/approved-users.js` the way `db/__tests__/dashboard-index.test.ts` mocks mongo.
  - `resolveAccess("staff@atomiclabs.io")` with no row → `{ allowed: true, role: "editor", source: "domain" }`
  - `resolveAccess(" Staff@AtomicLabs.IO ")` → same as above
  - `resolveAccess("friend@gmail.com")` with row `{ role: "viewer" }` → `{ allowed: true, role: "viewer", source: "list" }`
  - `resolveAccess("lead@atomiclabs.io")` with row `{ role: "admin" }` → role `"admin"`, source `"list"`
  - `resolveAccess("x@atomiclabs.io.evil.com")` → `{ allowed: false, role: null, source: "none" }`
  - `resolveAccess("x@evilatomiclabs.io")` → not allowed
  - `resolveAccess(undefined)` → not allowed
  - with `process.env.DASHBOARD_ADMIN_EMAILS = "owner@atomiclabs.io, Boss@example.com"`, `resolveAccess("boss@example.com")` → `{ allowed: true, role: "admin", source: "bootstrap" }`
  - when `getApprovedUser` rejects (Mongo down): `staff@atomiclabs.io` → editor allowed; `friend@gmail.com` → not allowed; the call does not throw
  - `roleAtLeast("editor", "viewer") === true`; `roleAtLeast("viewer", "editor") === false`

- [ ] **Step 2: Write failing tests** in `src/lib/db/__tests__/approved-users.test.ts`:
  - `getApprovedUser(" A@B.com")` calls collection `"approved_users"` `findOne({ email: "a@b.com" })`
  - a second call within 60 s is served from cache (one `findOne`); after `clearApprovedUsersCache()` it queries again
  - `upsertApprovedUser` calls `updateOne({ email }, { $set: { email, role, added_by }, $setOnInsert: { added_at } }, { upsert: true })` and clears the cache
  - `removeApprovedUser` calls `deleteOne({ email })` and clears the cache

- [ ] **Step 3: Run to see them fail.** Run: `cd services/dashboard && pnpm vitest run src/lib/__tests__/access.test.ts src/lib/db/__tests__/approved-users.test.ts`. Expected: FAIL (modules not found).

- [ ] **Step 4: Implement.**
  - Add `approvedUsers: "approved_users"` to `COLLECTIONS`, plus `createIndex({ email: 1 }, { unique: true })` in `ensureReadLayerIndexes`.
  - The store caches lookups in a `Map<email, { value: ApprovedUser | null; at: number }>` (TTL 60 000 ms). It caches misses too.
  - Precedence in `resolveAccess`:
    1. bootstrap env;
    2. list row;
    3. domain rule (`endsWith("@atomiclabs.io")` after normalize);
    4. none.

    A store error is caught and logged at most once a minute, then evaluation continues at step 3.

- [ ] **Step 5: Run the tests.** Same command. Expected: PASS.

- [ ] **Step 6: Commit**
  ```bash
  git add src/lib/access.ts src/lib/db/approved-users.ts src/lib/db/collections.ts src/lib/__tests__/access.test.ts src/lib/db/__tests__/approved-users.test.ts
  git commit -m "feat(dashboard): access rule and approved-users list"
  ```

### Task 2: Sign-in uses the rule; session carries the role

**Files:**
- Modify: `src/lib/auth.ts`, `src/app/auth/signin/page.tsx`, `src/app/auth/error/page.tsx`
- Create: `src/types/next-auth.d.ts`
- Test: `src/lib/__tests__/auth-callbacks.test.ts`

**Interfaces:**
- Consumes: `resolveAccess` (Task 1)
- Produces:
  - `authConfig.callbacks.signIn` returns `(await resolveAccess(profile?.email)).allowed`
  - the `jwt` callback sets `token.role` when `user` is present
  - the `session` callback sets `session.user.role: Role | null`

- [ ] **Step 1: Write failing tests** (import `authConfig`, not the `NextAuth()` result):
  - `signIn({ profile: { email: "friend@gmail.com" } })` with the list row → `true`
  - without the row → `false`
  - `staff@atomiclabs.io` → `true`
  - the `jwt` callback with `{ token: {}, user: { email: "staff@atomiclabs.io" } }` → token has `role: "editor"`
  - the `session` callback copies `token.role` to `session.user.role`
  - `signIn` records `{ kind: "signed_in" }` for an allowed email and `{ kind: "denied_signin" }` for a denied one (mock `recordGateEvent`; Task 3 creates it, so stub the module path `@/lib/db/auth-gate-events` in the test)
- [ ] **Step 2: Run to see them fail.** Run: `pnpm vitest run src/lib/__tests__/auth-callbacks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the callbacks and the type augmentation.
  - Sign-in page text: "Sign in with your Google account".
  - Error page: for `?error=AccessDenied`, show "This Google account isn't approved for the Atomic dashboard. Ask an admin to add you."
- [ ] **Step 4: Run tests + typecheck.** Run: `pnpm vitest run src/lib/__tests__/auth-callbacks.test.ts && pnpm typecheck`. Expected: PASS, no type errors.
- [ ] **Step 5: Commit** — `feat(dashboard): sign-in allows approved people and carries role`.

### Task 3: Gate decision (pure) + middleware

**Files:**
- Create: `src/lib/auth-gate.ts`, `src/lib/db/auth-gate-events.ts`
- Modify: `middleware.ts`, `src/lib/db/collections.ts` (`auth_gate_events` with TTL on `last_seen` of 30 days and unique `{ who, path, day }`; `auth_gate_settings`)
- Test: `src/lib/__tests__/auth-gate.test.ts`

**Interfaces:**
- Consumes: `resolveAccess`; `auth` from `src/lib/auth.ts`
- Produces:
  - `runGate(input: { pathname: string; method: string; ua: string; bearer: string | null; email: string | null; mode: GateMode }, deps: { resolveAccess: typeof resolveAccess; serviceTokens: Map<string, string>; isPaused: () => Promise<boolean>; recordEvent: (e: GateEvent) => void }): Promise<{ action: "allow" | "log-allow" | "block-401" | "redirect-signin"; who: string }>`. It never throws.
  - `src/lib/db/auth-gate-events.ts`:
    - `recordGateEvent(e: GateEvent): void` (fire-and-forget upsert)
    - `listGateEvents(p: { sinceDays: number }): Promise<GateEventRow[]>`
    - `isGatePaused(): Promise<boolean>` (30 s cache, false on error)
    - `setGatePaused(paused: boolean, by: string): Promise<void>`
    - `GateEvent = { kind: "would-block" | "blocked" | "signed_in" | "denied_signin"; who: string; method: string; path: string; ua: string }`
  - `type GateMode = "off" | "log" | "enforce"`
  - `gateMode(raw: string | undefined): GateMode` (unset or unknown → `"log"`, case-insensitive)
  - `isPublicPath(pathname: string, method: string): boolean`
  - `parseServiceTokens(raw: string | undefined): Map<string, string>` (token → name)
  - `decideGate(input: { pathname: string; method: string; allowed: boolean; mode: GateMode }): { action: "allow" | "log-allow" | "block-401" | "redirect-signin" }`

- [ ] **Step 1: Write failing tests:**
  - **Login Safety 1:** `runGate(deps)` (the testable core the middleware calls) returns `allow` when `deps.resolveAccess` throws, even in `enforce`
  - **Login Safety 3:** `runGate` with `paused: true` and mode `enforce` returns `log-allow` for a denied request
  - **Login Safety 2:** a `log-allow` decision calls `deps.recordEvent` once with `{ who, method, path, ua }`; an `allow` decision doesn't call it
  - `isPublicPath`:
    - `true` for `/api/auth/callback/google`, `/auth/signin`, `/health`, `/api/subscribe` (POST and OPTIONS), `/api/agent/image-callback`, `/api/cache/invalidate`, `/_next/static/x.js`, `/favicon.ico`, `/guide/01-overview.md`
    - `false` for `/api/sites/list`, `/sites`, `/`, `/api/subscribe-admin`, `/guide`
  - `decideGate`:
    - when `allowed` → `allow` in every mode
    - not allowed + `off` → `allow`
    - not allowed + `log` → `log-allow`
    - not allowed + `enforce` + `/api/sites/list` → `block-401`
    - not allowed + `enforce` + `/sites` → `redirect-signin`
    - a public path → `allow` even when not allowed and enforcing
  - `parseServiceTokens("ops:abc, bulk:def")` → `Map{ abc→ops, def→bulk }`; `parseServiceTokens(undefined)` → empty; `"nocolon"` is skipped
  - `gateMode(undefined) === "log"`; `gateMode("ENFORCE") === "enforce"`
- [ ] **Step 2: Run to see them fail.** Run: `pnpm vitest run src/lib/__tests__/auth-gate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `auth-gate.ts`** (pure, no `next` imports).
- [ ] **Step 4: Rewrite `middleware.ts`** so it only gathers inputs, calls `runGate` and maps its action to a response. It is wrapped in `try/catch`, and a catch returns `NextResponse.next()` after logging the `[auth-gate] error` line. Write it as `export default auth(async (req) => …)` with `export const config = { runtime: "nodejs", matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] }`. The flow:
  1. A public path returns `NextResponse.next()` without calling `resolveAccess`.
  2. Find who is calling. A Bearer token in the service tokens → `who = "service:<name>"`, allowed. Otherwise use `req.auth?.user?.email` → `resolveAccess`.
  3. `decideGate`. On a non-`allow` action, log one line in the Global Constraints format.
  4. `block-401` → `NextResponse.json({ error: "sign-in required" }, { status: 401 })`. `redirect-signin` → `/auth/signin?callbackUrl=<path>`.
- [ ] **Step 5: Run tests + typecheck + build.** Run: `pnpm vitest run src/lib/__tests__/auth-gate.test.ts && pnpm typecheck && pnpm build`. Expected: PASS. The build succeeding with `runtime: "nodejs"` proves the Mongo driver is allowed in middleware.
- [ ] **Step 6: Commit** — `feat(dashboard): auth gate middleware with log/enforce modes`.

### Task 4: Home page keeps its numbers behind the gate

**Files:**
- Create: `src/lib/internal-fetch.ts`
- Modify: `src/app/page.tsx`
- Test: `src/lib/__tests__/internal-fetch.test.ts`

**Interfaces:**
- Produces: `internalFetchJson(path: string, cookie: string | null): Promise<Record<string, unknown>>`. It uses base `process.env.NEXTAUTH_URL ?? "http://localhost:3001"`, a 15 s timeout and `cache: "no-store"`, and returns `{}` on any failure (today's `fetchJson` behaviour).

- [ ] **Step 1: Write failing tests** (mock global `fetch`):
  - it calls `${NEXTAUTH_URL}/api/site-stats` with header `cookie: "a=b"` when given `"a=b"`
  - it sends no cookie header for `null`
  - a non-OK response → `{}`
  - a thrown fetch → `{}`
- [ ] **Step 2: Run to see them fail.** Run: `pnpm vitest run src/lib/__tests__/internal-fetch.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then make `page.tsx` read `(await headers()).get("cookie")` once and pass it to all six calls (currently lines 39–44). Delete the local `fetchJson`.
- [ ] **Step 4: Run tests + typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** — `fix(dashboard): home page forwards the session cookie to its own API`.

### Task 5: Server actions check the role

**Files:**
- Modify: `src/lib/access.ts`; `src/actions/agent.ts`, `domains.ts`, `bulk-publish.ts`, `per-topic-migration.ts`, `review.ts`, `sites.ts`, `sync.ts`, `wizard.ts`
- Test: `src/lib/__tests__/require-role.test.ts`

**Interfaces:**
- Produces: `requireRole(min: Role): Promise<{ email: string; role: Role }>`. It reads `auth()` and calls `resolveAccess`. It throws `Error("Not signed in")` or `Error("Not allowed")`. When `gateMode(process.env.AUTH_GATE_MODE) !== "enforce"` it returns `{ email: "gate-not-enforced", role: "admin" }` at once, so log mode changes no behaviour.

- [ ] **Step 1: Write failing tests** (mock `@/lib/auth` `auth`):
  - enforce + editor session → resolves
  - enforce + viewer session with `min: "editor"` → rejects `"Not allowed"`
  - enforce + no session → rejects `"Not signed in"`
  - log mode + no session → resolves
- [ ] **Step 2: Run to see them fail.** Expected: FAIL.
- [ ] **Step 3: Implement `requireRole`.** Then add it as the first line of every exported async function in the eight action files:
  - functions whose names start with `fetch`, `read`, `get` or `suggest` → `requireRole("viewer")`;
  - all others → `requireRole("editor")`.
- [ ] **Step 4: Run the whole dashboard suite + typecheck.** Run: `pnpm test && pnpm typecheck`. Expected: PASS. Existing action tests run with `AUTH_GATE_MODE` unset (log), so they're unaffected.
- [ ] **Step 5: Commit** — `feat(dashboard): server actions check the caller's role`.

### Task 6: Settings → Access (list API + page + guide)

**Files:**
- Create: `src/app/api/settings/access/route.ts`, `src/app/api/settings/access/gate/route.ts`, `src/app/settings/access/page.tsx`, `public/guide/30-access.md`
- Modify: `src/app/settings/layout.tsx` (add `{ label: "Access", href: "/settings/access" }`), `src/app/guide/page.tsx` (`GUIDE_PAGES` add `{ slug: "30-access", title: "Access & Approved People" }`)
- Test: `src/app/api/settings/access/__tests__/route.test.ts`

**Interfaces:**
- Consumes: `requireRole`, `listApprovedUsers`, `upsertApprovedUser`, `removeApprovedUser`, `normalizeEmail`
- Produces:
  - `GET` → `{ users: ApprovedUser[], bootstrapAdmins: string[] }`
  - `POST { email, role }` → `{ ok: true }`
  - `DELETE ?email=` → `{ ok: true }`
  - errors → 400/403 `{ error: string }`
  - All methods need `admin`, whatever `AUTH_GATE_MODE` is: this route calls `resolveAccess` itself instead of the mode-relaxed `requireRole`.

- [ ] **Step 1: Write failing tests:**
  - non-admin GET → 403
  - admin POST `{ email: "Friend@Gmail.com ", role: "viewer" }` → `upsertApprovedUser("friend@gmail.com", "viewer", <admin email>)`
  - POST `"nope"` → 400 `"Enter a valid email"`
  - POST role `"owner"` → 400 `"Role must be admin, editor or viewer"`
  - DELETE own email → 400 `"You can't remove yourself"`
  - a DELETE, or a POST downgrading a role, that would leave zero admins (counting `DASHBOARD_ADMIN_EMAILS`) → 400 `"There must be at least one admin"`
- [ ] **Step 2: Run to see them fail.** Run: `pnpm vitest run src/app/api/settings/access`. Expected: FAIL.
- [ ] **Step 2b: More failing tests** for `src/app/api/settings/access/gate/route.ts`:
  - `GET` (admin) → `{ mode, paused, events: [...] }`, grouped by who, with `signed_in` people flagged
  - `POST { paused: true }` (admin) → `setGatePaused(true, <admin email>)`
  - a non-admin → 403
- [ ] **Step 3: Implement the routes,** then the page as a client component in the style of `settings/email/page.tsx`. At the top of the page, add a **Login lock** panel:
  - the current mode (off / log / enforce) and the Pause toggle;
  - **"Would have been blocked (last 3 days)"**: a table of who / what / how many / last seen, with an **Approve** button on rows where `who` is a signed-in email that isn't approved (it opens the add form pre-filled);
  - **"Signed in OK"**: everyone who signed in, to check that the team has tested.

  Below the panel:
  - a table of email / role / added by / added at with a Remove button;
  - an add form with email, a role select (default `editor`) and an Add button;
  - a note: "Anyone with an @atomiclabs.io Google account can sign in as editor. Add other Google accounts here."
  - Bootstrap admins are shown read-only.
- [ ] **Step 4: Write `30-access.md`:**
  - who can sign in, and the roles;
  - adding and removing people, and that removal works within a minute;
  - sign-in is Google accounts only;
  - the report and the Approve button;
  - the two undo levers: the Pause toggle (instant), and `AUTH_GATE_MODE=off` plus a restart.
- [ ] **Step 5: Run tests + typecheck.** Expected: PASS.
- [ ] **Step 6: Commit** — `feat(dashboard): Settings → Access page for approved people`.

### Task 7: Docs for token callers + local verification

**Files:**
- Modify: `public/guide/19-bulk-image-api.md`, `public/guide/22-ops-console-api.md`. Add "Requires `Authorization: Bearer <token>` (ask an admin for a service token)", and add the header to each dashboard `curl` example.
- Modify: `.env.local.example`. Add `AUTH_GATE_MODE=log`, `DASHBOARD_ADMIN_EMAILS=`, `DASHBOARD_SERVICE_TOKENS=`.

- [ ] **Step 1: Update the two guides and the env example.**
- [ ] **Step 2: Local run, log mode.** `grid dev` with `AUTH_GATE_MODE=log`.
  - In a private window, `http://localhost:3000/sites` still loads, and the logs show `[auth-gate] would-block GET /sites who=anon`.
  - `curl -s -o /dev/null -w "%{http_code}" localhost:3000/api/sites/list` → `200`, plus a would-block line.
- [ ] **Step 3: Local run, enforce mode.** Restart with `AUTH_GATE_MODE=enforce` and check each:
  - **Signed out:**
    - `/sites` redirects to `/auth/signin?callbackUrl=%2Fsites`
    - `curl localhost:3000/api/sites/list` → `401`
    - `curl -X OPTIONS localhost:3000/api/subscribe -o /dev/null -w "%{http_code}"` → `204` or `200`
    - `curl -X POST localhost:3000/api/cache/invalidate` → `401` with body `{"error":"unauthorized"}`, the route's own check rather than the gate's
    - `curl -H "Authorization: Bearer <test token>" localhost:3000/api/site-stats` → `200`
  - **Signed in with an @atomiclabs.io account:**
    - the home page shows numbers, not empty cards
    - Settings → Access lists people; adding `friend@gmail.com` works; removing yourself is refused
- [ ] **Step 4: Stop for Asaf's local test and approval.** No push until he says so.
- [ ] **Step 5: Commit** — `docs(dashboard): service token required for ops and bulk image APIs`.

### Task 8: Production rollout (each step needs Asaf's go-ahead)

- [ ] **Step 1: Set CloudGrid env and secrets** after asking Asaf. He types his own email:
  - `AUTH_GATE_MODE=log`
  - `DASHBOARD_ADMIN_EMAILS=<his email>`
  - `DASHBOARD_SERVICE_TOKENS` with one token per known caller (generate with `openssl rand -hex 24`; mention names in chat, never tokens)
  - confirm `CACHE_INVALIDATE_SECRET` is set on both services
  - **do not set `N8N_CALLBACK_SECRET`**: n8n sends no secret header today, so setting it would break every article image
- [ ] **Step 2: Push `asaf-dev` and print the compare URL.** Asaf merges; `grid plug` **only with his explicit OK**.
- [ ] **Step 3: Check sign-in works in production** before enforcing. Asaf signs in at `/auth/signin` with Google and lands on `/`. If Google rejects the redirect URI, fix it in Google Cloud Console first. Enforcing without working sign-in locks everyone out.
- [ ] **Step 4: Watch for 3–5 days.** Check Settings → Access → "Would have been blocked", plus `gridctl_logs` for `[auth-gate] would-block` and `[auth-gate] error`. List the unique path and user-agent pairs. Ask Dana, Gilad and Michal to sign in once, and check they show under "Signed in OK".
  - Browsers on pages are expected.
  - Anything else is a caller to fix with a token or a public path. Get Asaf's OK for each.
- [ ] **Step 5: Switch on enforce** only when Login Safety rule 5 holds. With Asaf's OK, set `AUTH_GATE_MODE=enforce` and restart or plug. If anyone reports being blocked, Asaf hits **Pause** first and we look second.
- [ ] **Step 6: Production checks after enforce:**
  - `curl https://sites-platform-e297--atomic.cloudgrid.io/api/sites/list` → `401`
  - the newsletter form on one live site (e.g. wagnotes.com) still subscribes
  - the next generated article gets its image (n8n callback)
  - the home page shows numbers
  - Dana and Gilad can sign in
