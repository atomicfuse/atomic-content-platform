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

The `domain-vetting` skill does all of this; install it from the `.skill` file posted in #adops-ngc. You need to be logged in to **Majestic** and **ExpiredDomains** in Chrome. Without the skill, do these checks in order:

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

**Flow per site.** Create one site at a time, and check `dashboard-index.yaml` on main between creates:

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

   Later, optional: the MCP tool `create_ga4_property` can do this server-side once the dashboard's service account is an Editor on the GA account.
   **Settings:** `POST /api/sites/save {domain, configUpdates: {tracking: {ga4: "G-…"}}}` and `{configUpdates: {groups: ["ready"]}}`. A 500 "not a fast forward" happens while image commits land, so just retry.
4. **Header sizes** (the look Asaf set on bbsdoorgames): `theme_logo_height: 62`, `theme_logo_height_footer: 76`, `theme_menu_item_font_size: 15`. Use logo 56 for long names such as comebackradio and sunsetfare.
   - **Always check** at 1024, 1280 and 1440 px that the menu items stay on one line, aren't trimmed and aren't crowded.
   - Below 768 px the nav is hidden; that's expected.
5. **Go live:** Site Settings → **Attach Domain**, then **Apply to Live Site** + Confirm (this merges staging to main). Attach can throw once; reload and retry.
6. **Verify on the real domain:**
   - the homepage, one article and one category page return 200;
   - GA4 loads through the `/_server-islands/PixelLoader` island, not the main HTML;
   - the site list shows **Live** with the real domain.
7. **Repeats:** remove or replace near-duplicate articles only through the UI. Content tab → delete → "Delete from Staging", then **Apply to Live Site**, which cleans prod KV, Mongo and R2.

**Traps seen:**
- Two creates back to back raced `dashboard-index.yaml`, and a later create dropped earlier sites from git while Mongo still showed them. Create one site at a time and diff the index after a batch.
- Off-topic articles can come from broad aggregator filters (dog articles on a cat site). Fix them only if asked.

**Slack after go-live:** post to #adops-ngc listing **each live site with its topics and article counts**. **Don't mention publishing days**, and **never post the redirect CSV.**

## 4. Backlink redirects (301) for Cloudflare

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
- Paths appear **with and without** a trailing slash. File names (`.html`, `.htm`, `.pdf`) appear once, plus the slash form only if Majestic recorded it.
- `&` in a target is written as `%26`.

Example lines:

```
comebackradio.com/home,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE
comebackradio.com/home/,https://comebackradio.com/,301,FALSE,TRUE,FALSE,FALSE
```

Upload: Cloudflare → Bulk Redirects → the list → Upload CSV, then make sure the list's rule is enabled for the zone.

## 5. After launch

- **Similarweb:** the dashboard's Similarweb column is updated through "Update Similarweb data" (`POST /api/sites/similarweb/import {csv}`). Public similarweb.com pages block automated checks after a few loads, so use a Pro export. Don't scrape.
- **Seeing a site in KV:** see CLAUDE.md "KV seeding". Live sites need a re-seed after schema changes (CLAUDE.md "KV Schema Evolution").

---

Related: the `domain-vetting` skill (vetting steps 1–6 as a tool). The planned Site Platform MCP will turn sections 3–4 into tools; until it ships, follow this runbook.
