# Runbook: new domains → live sites → backlink redirects

How the team finds, vets and buys domains, turns them into live sites on the platform, and keeps their old backlinks working. Written from the December 2026 batches (20 sites across 2026-12-06 and 2026-12-08). Every rule here exists because something went wrong without it.

Any Claude session working in this repo should follow this runbook when asked to "find domains", "vet these domains", "create sites for these domains", "add articles", "make it live" or "redirect the backlinks".

---

## 1. Finding domains

**Where:** only **dropped .com domains from ExpiredDomains.net** (member area → Deleted Domains → .com) that are free to register right now. No auctions, no GoDaddy closeouts (transfers take too long), no bidding.

**Name shape first, before any scoring:**
- short, broad and brandable: 1–2 words, about 14 letters or fewer, a topic that isn't narrow;
- no numbers, no hyphens;
- never a place, person, band, shop, B&B or other business name, even with a high TF. For example, "acousticmusicsandiego.com" is out even at TF 100.

**Quality bar:** Majestic Trust Flow **10+** (Historic index). If not enough pass, offer to lower the bar to TF 5+ or to search again tomorrow, since the drop list changes daily. Expect a low yield: of about 400 TF10+ names in ExpiredDomains, about 9 have real Majestic TF10+, and 1–4 of those pass vetting.

**ExpiredDomains filters that work:** `fwhois=22` (available), `fadult=1`, `fnumhost=1`, `fsephost=1`, `fworden=1`, `fwordcountmax=2`, `fmaxhost=14` (or drop `fworden` and use `fmaxhost=12` for brandables), `fmseotf=10`, `flimit=200`, sorted `o=domainpop&r=d`.

### Protect the ExpiredDomains account (this got an account blocked on 2026-12-06)
- Browse **one page at a time by normal navigation**, with about 20 seconds between page loads.
- Load **at most about 10 pages per session**.
- **Never** `fetch()` ExpiredDomains pages from scripts, never open pages in parallel, never scrape.
- The person must already be logged in, in their own Chrome. Claude never types passwords or solves CAPTCHAs.

## 2. Vetting each domain

The `domain-vetting` skill does all of this; it lives in this repo at `tools/skills/domain-vetting/`. You need to be logged in to **Majestic** and **ExpiredDomains** in Chrome. Without the skill, do these checks in order:

1. **Free to register?** `https://rdap.verisign.com/com/v1/domain/<d>`: 404 means free.
2. **Google Safe Browsing (mandatory):** `https://transparencyreport.google.com/transparencyreport/api/v3/safebrowsing/status?site=<d>` → `"sb.ssr",N`.
   - 1 = clean and 6 = no data: both are OK.
   - **2 or 3 = unsafe → AVOID**, no exceptions.
   - Pause between calls.
3. **Blacklists:** Spamhaus DBL (`<d>.dbl.spamhaus.org`) and SURBL (`<d>.multi.surbl.org`) via DNS. Any listing → AVOID.
4. **The full Wayback URL list,** not just homepages: `web.archive.org/cdx/search/cdx?url=<d>/*&fl=original&collapse=urlkey`. Scan for:
   - pharmacy slugs (`buy-…-without-prescription`, `…-price`);
   - knockoff brands ("cheap jordans", "michael kors", "replica");
   - Chinese, Japanese or Thai shop or gambling paths.

   Fetch one at a time, about 5 s apart, because Wayback returns 429 on parallel requests.
5. **Homepage titles per year** from Wayback. The most common failure is a Chinese gambling takeover: titles like "<brand>（中国）官方网站", "…体育", "万搏", "Slot Gacor", "JILI".
6. **Majestic (Historic):**
   - **Summary:** TF/CF, referring domains, topics, and **the page title Majestic last saw**. Always read it: it caught a fish-game gambling takeover that Wayback missed.
   - **Anchor text and referring domains:** look for casino, carding, knockoff or pharma anchors, link farms, and TF coming from one single site.

**With the MCP:** the `vet_domains` tool runs these checks as a background job (up to 20 domains, about 3 minutes a domain). Concurrent vetting jobs and backlinks runs share one pace towards the Wayback Machine, so a second job waits behind the first. If a job is interrupted, continue it with `resume_job`. Read Majestic in the browser first and pass `tf`, `last_title` and `anchors_flagged` per domain. Without that data (or without a domain's `tf` or `last_title`) a domain is never a plain BUY. A "BUY, with a note" whose note says a check couldn't be read (Safe Browsing, registration, blacklists, archive titles, Majestic) is checked by hand in the browser before the domain is listed or posted. Don't paste the tool's `slack_text` as it is: build the post by the rules below, and leave AVOIDs out unless asked. Logins to ExpiredDomains and Majestic stay in the person's own Chrome.

**Verdict labels for Slack:**
- **BUY**
- **BUY, with a note** plus a one-line reason. Never "OPTIONAL".
- **AVOID** plus a one-line reason. Never "skip" or "don't buy".

Usually fine: spam links *pointing at* a clean domain (they can be disavowed), a small business whose own site went dark (BUY with a note, and never present the new site as that business), parking pages between owners.

**Posting the list:** to **#adops-ngc**, tagging **Dana** and **Gilad**. Don't mention the Google check, since a clean result is assumed. When some of Dana's suggested domains failed, say so in one line.

## 3. Creating the sites (production dashboard)

Agree each site's **main category and 4–5 simple menu topics** with Asaf before creating anything. If the aggregator has too few stories for a topic, simplify or rename the topic.

**Targets for every new site:**
- **30–35 articles**, and **every menu topic has at least 3** ("never empty").
- **Publishing:** 1 article per day on **1–2 random weekdays** per site, not every day.
- **GA4 ID** set, group set to **`ready`**, the real domain **attached**, then **Apply to Live**.

**With the MCP:** `suggest_topics` proposes the topics. `launch_site` runs the whole flow as one job of about 1 to 1.5 hours, in this order: create → fill topics → wait for the articles → coverage gate → settings (GA4, header defaults, `ready` added to the site's groups) → `confirm_go_live` → go live (publish) → attach the domain → verify.
- **Before calling it:** make the GA4 property in the browser (step 3 below), because `ga4` is a required input. The `custom_domain` must already be a Cloudflare zone (check with `list_available_zones`). Required inputs: slug, site name, vertical, 4–5 topics, `ga4`, `custom_domain`. Optional: tagline, theme, audience, tone, `preferred_days` (1–2), `articles_per_day` (1–2), company (only when the person names one; the default is no company, and `update_site` sets ATL, NGC or none later), groups, header sizes.
- **Its two stops work the same way:** the coverage gate (a topic under 3 articles: add dedicated articles first) and `confirm_go_live` (show the person the summary and get a yes). At each, `get_job` shows a `confirm_token` to the job's owner; call `resume_job` with `{ job_id, confirm_token }`. The token is single use, lasts 10 minutes and only the owner can use it.
- **Failed or interrupted:** resume with `resume_job` and no token, once the cause is fixed.
- **Abandoning:** an open launch (running or waiting at a stop) holds its slug and domain until it finishes or is cancelled. `cancel_job` (the owner or an admin) ends a job that is waiting at a stop or interrupted; it can't be resumed afterwards, and the domain is free again (a site it already created stays, so relaunch with a new slug).

The tools `create_site`, `fill_topics`, `generate_dedicated_article`, `update_site`, `publish_live`, `attach_domain` and `verify_live` do the same steps one at a time. The `new-site` skill (`tools/skills/new-site/`) walks through it.

**Flow per site.** Create one site at a time. Index writes are now compare-and-swap and MCP creates queue behind one lock, so creates no longer drop each other, but one at a time keeps each create's progress easy to follow. After a batch, check `dashboard-index.yaml` on main:

1. **Wizard.** Slug = the domain without `.com`; 4–5 topics; schedule as above.
   - The wizard is finished only when the panel says **"Syncing site to Worker KV"**. "Staging site is ready!" appears earlier.
   - **Topic filter "Propose" often returns 502:** use a real click on Retry, since a JS `.click()` does nothing. If a topic keeps failing, rename it. Examples that kept failing: "Games", "Video Game Music", "Japanese Pop Culture", "Concerts & Festivals", "Toys & Gear".
   - A deploy that hits the 60 s limit after committing: "Retry Deploy" is safe.
2. **Articles.**
   - `POST /api/agent/generate {siteDomain, branch: "staging/<slug>", count, topicName?}`. It returns 502 at the 60 s gateway but the job is queued; check `/api/queue?status=waiting,active,completed`. Jobs commit everything at the end (about 15 min) and often create fewer than requested, so top up.
   - **Check the queue first:** someone may already have run a job for that site.
   - **Thin topics:** `POST /api/agent/generate-dedicated {siteDomain, branch, userPrompt: "For the <Topic> section: <subject>. Tag it <Topic>."}`, one per site at a time, about 45 s apart. Nearly 100% get created.
   - **Counting topics:** the site's category page matches an article by its `topics:` field, otherwise by **any** tag slug (not just the first tag), and counts only **published** articles. Count the same way before deciding a topic is empty.
3. **Google Analytics** (browser, in the person's signed-in Chrome; written from what Claude Cowork did in December 2026). Each site gets its own GA4 property and web stream.
   1. **Login:** use `accounts@ngcdigital.io`. Chrome defaults to a personal Google login that has no GA accounts, so add `?authuser=accounts@ngcdigital.io` to every analytics.google.com and tagmanager.google.com URL.
   2. **Account:** always the **ATL Content Network** GA account (ID `328395426`). The other accounts on that login (AtomicLabs.io, NGC Digital, DAZZR) are not used for these sites.
   3. **Create page:** `https://analytics.google.com/analytics/web/?authuser=accounts@ngcdigital.io&r=1#/a328395426p558508368/admin/property/create`. Change the `r=` number on each load (r=1, r=2, …): if only the part after `#` changes, the page doesn't reload.
   4. **Property name:** the bare domain in lowercase, with no www and no https, e.g. `soulgumbo.com` (and `culturesidenotes.com` even if written "CultureSideNotes.com").
   5. **Time zone and currency:** United States, Los Angeles time, and US Dollar. Both are already the defaults, so just confirm. **If a site clearly targets another country** (e.g. a French site), ask before using the US defaults.
   6. **Next → Business details:** Industry = **Other Business Activity**, Business size = **Small (1 to 10 employees)**. GA requires a size. Next.
   7. **Business objectives:** tick only **Other business objectives** → **Create**.
   8. **Start collecting data → Web.**
   9. **Web stream:** keep the `https://` dropdown and type `www.<domain>`, so the URL is `https://www.<domain>` (www is wanted). Stream name = the bare domain. Leave Enhanced measurement on. **Create & continue.**
   10. A "Set up a Google tag" panel opens. Close it; the property is done.
   11. **Measurement ID:**
       1. Find the property ID with the account/property picker (top left). Search each domain on its own, because broad searches like ".com" are capped and miss properties.
       2. Check each domain appears **only once**. Two results mean a duplicate property was created.
       3. Open `…#/a328395426p<PROPERTY_ID>/admin/streams/table/` → click the stream → the Measurement ID `G-XXXXXXXXXX` is at the top right of "Web stream details".
   12. **Copy the ID as text, never from a screenshot** (0/O mix-ups). Read it from the page with JavaScript (a `G-[A-Z0-9]+` regex over `document.body.innerText`), and in the same read check that the stream name and URL match the domain.
   13. **Give the person plain text, not a table**, one domain per pair of lines:
       ```
       domain.com
       G-XXXXXXXXXX
       ```
       Tag IDs, only if asked: older properties have a `GT-` ID. Properties created from late November 2026 get a `GTM-` container ID instead, found on the property's container page in Tag Manager (Accounts filter = "Inherited access").

   **Traps:**
   - The first text typed into Property name after the page loads often doesn't land. Read the input's value back before **Next**, and retype if it's empty.
   - **Next** can register before the name, which leaves the form on step 1. Check you're on Business details before picking the industry.
   - Locate the dropdown, checkbox, Create button and stream fields again on each screen. References from an earlier screen don't carry over.
   - Google sometimes shows **"Verify it's you"**. Claude can't do that step: stop and ask the person to verify in Chrome, then continue.
   - Tag Manager's "Google tags" tab is gone. Use the GA stream details page for Measurement IDs.
   - Never sign in, change account settings or accept terms on the person's behalf.

   The GA4 property is always created in the browser (steps above). There is no MCP tool for it yet.
   **Settings:** `POST /api/sites/save {domain, configUpdates: {tracking: {ga4: "G-…"}}}` and `{configUpdates: {groups: ["ready"]}}`. A 500 "not a fast forward" happens while image commits land, so just retry.
4. **Header sizes** (the look Asaf set on bbsdoorgames): `theme_logo_height: 62`, `theme_logo_height_footer: 76`, `theme_menu_item_font_size: 15`. Use logo 56 for long names such as comebackradio and sunsetfare.
   - **Always check** at 1024, 1280 and 1440 px that the menu items stay on one line, aren't trimmed and aren't crowded.
   - Below 768 px the nav is hidden; that's expected.
5. **Go live:** Site Settings → **Attach Domain**, then **Apply to Live Site** + Confirm (this merges staging to main). Attach can throw once; reload and retry.
   The dashboard buttons above and the MCP tools below are separate paths; use one or the other. The MCP order differs from the button order.

   **With the MCP, in this order:**
   1. `publish_live` first. This is the gated first go-live: it needs the `ready` group, at least 3 articles per topic and a GA4 id, and makes the site Ready.
   2. Then `attach_domain`. It makes the site Live and copies staging to production. It refuses a site still in Staging ("Run publish_live on it first").
   3. Then `verify_live`.
   - `publish_live` and `attach_domain` are each two-step: a dry run returns a `confirm_token`, then call again with it. Both run as jobs: poll `get_job`. Confirm with the person before each.
   - `launch_site` does the same order after `confirm_go_live`: go-live, attach, verify.
   - Later staging edits on a Live site use `publish_live` again; for Ready or Live sites its checks are information only.
6. **Verify on the real domain:**
   - the homepage, one article and one category page return 200;
   - GA4 loads through the `/_server-islands/PixelLoader` island, not the main HTML;
   - the site list shows **Live** with the real domain.
7. **Repeats:** remove or replace near-duplicate articles only through the UI. Content tab → delete → "Delete from Staging", then **Apply to Live Site**, which cleans prod KV, Mongo and R2.

**Traps seen:**
- Two creates back to back once raced `dashboard-index.yaml` (December 2026), and a later create dropped earlier sites from git while Mongo still showed them. Index writes are compare-and-swap since then; still diff the index after a batch.
- Off-topic articles can come from broad aggregator filters (dog articles on a cat site). Fix them only if asked.

**Slack after go-live:** post to #adops-ngc listing **each live site with its topics and article counts**. **Don't mention publishing days**, and **never post the redirect CSV.**

## 4. Backlink redirects (301) for Cloudflare

**With the MCP:** `build_backlink_redirects` does steps 2–5 as a job and returns the review list and the Cloudflare CSV. Read Majestic Top Pages (Historic) in the browser first and pass the old URLs with their referring-domain counts. Limits: 500 URLs per site, 10 sites per call, 2,000 URLs per call. Without URLs it uses the Wayback list (weaker), paced together with vetting jobs. If the job is interrupted, continue it with `resume_job`. Save the CSV for the person; they upload it. The `new-site` skill covers this.

The old domains have backlinks to pages that no longer exist. Redirect each one to the closest page on the new site, so the link value isn't lost. **The CSV is for Asaf to upload to Cloudflare himself. It never goes to Slack.**

1. **Get the old URLs:** Majestic Site Explorer → **Top Pages (Historic)** for each domain. Keep every URL with at least one referring domain.
2. **Drop junk and leave it as 404 on purpose:** spam search URLs (`/?s=…`, exam-dump spam), image files, `robots.txt`, and tracking or query-string URLs (`?utm_…`, `?nomobile=1`).
3. **Only redirect real 404s.** Check each source on the live new site, and never redirect over a real page.
4. **Pick a target that exists, in this order:**
   - the closest article;
   - else the closest menu topic page;
   - legal and contact pages → `/terms`, `/contact`;
   - else the homepage.

   Check that every target returns 200.
5. **Write two files:**
   - a review list (host, from, to, match type, what the old page was, referring-domain count) under `docs/test-results/<date>-…/`;
   - the upload CSV under `docs/plans/<date>-…-cloudflare.csv`.

**Cloudflare Bulk Redirects CSV format (exact):**
- No header row. 7 columns: `source,target,301,FALSE,TRUE,FALSE,FALSE`. In order: source, target, status, preserve query string, include subdomains (TRUE also covers `www.`), subpath matching, preserve path suffix.
- The source has no scheme (`example.com/old-page`); the target is a full URL (`https://example.com/new-page`).
- Paths appear **with and without** a trailing slash. File names (`.html`, `.htm`, `.pdf`, `.php`, `.asp`, `.aspx`) appear once, plus the slash form only if Majestic recorded it.
- `&` in a target is written as `%26`.

Example lines:

```
comebackradio.com/home,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE
comebackradio.com/home/,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE
```

Upload: Cloudflare → Bulk Redirects → the list → Upload CSV, then make sure the list's rule is enabled for the zone.

## 5. After launch

- **Similarweb:** (with the MCP, `import_similarweb` takes the CSV text.) The dashboard's Similarweb column is updated through "Update Similarweb data" (`POST /api/sites/similarweb/import {csv}`). Public similarweb.com pages block automated checks after a few loads, so use a Pro export. Don't scrape.
- **Seeing a site in KV:** see CLAUDE.md "KV seeding". Live sites need a re-seed after schema changes (CLAUDE.md "KV Schema Evolution").

---

Related: the `domain-vetting` and `new-site` skills (`tools/skills/`), and the Site Platform MCP guide in the dashboard (guide page 31). Sections 3–4 can be done with the MCP tools, or by hand as written here.
