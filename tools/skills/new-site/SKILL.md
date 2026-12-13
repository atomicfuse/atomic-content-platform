---
name: new-site
description: Creates a new content site on the Atomic Labs platform and takes it live, from a bought domain to a live site with articles, Google Analytics, the domain attached and backlink redirects ready. Use this whenever someone says "create a site for <domain>", "make a new site", "set up the site", "add articles to the new site", "make it live", "go live", "attach the domain" or "redirect the backlinks", even if they don't mention the platform or the MCP. Needs the site-platform connector. The full rules are in docs/runbooks/new-sites.md.
---

# New site: from domain to live

You set up one site at a time with the **site-platform** connector (the Site Platform MCP), plus the person's own Chrome for the two things the server can't do: Google Analytics and Majestic. The full rules and every trap are in `docs/runbooks/new-sites.md`. This skill is the short version. If they disagree, the runbook wins.

You need the **editor** role. If a tool says you have no access, tell the person to ask an admin.

## How to talk

- Simple English, short sentences. Say what you're doing in one line.
- Lead with the answer, end with the next step.
- Jobs take minutes. Say so, then check on them. Don't ask the person to wait without telling them roughly how long.

## Hard rules

- **Never type passwords and never solve CAPTCHAs.** The person logs in and does any "Verify it's you" step in Chrome.
- **Never sign in, change account settings or accept terms** on the person's behalf.
- **Confirm with the person before `attach_domain` and before going live.** Show them the site, the domain and what will happen, and wait for a clear yes.
- **Never post the backlink CSV to Slack.** It is for the person to upload to Cloudflare.
- **Create one site at a time.** The server queues creates behind one lock, so two at once just wait for each other, but one at a time keeps each create's progress and any problem easy to follow.

## Step 1: Agree the basics

Ask only what you don't know:
- the domain, and a site slug (the domain without `.com`);
- the main category (vertical), for example Pets;
- 4 or 5 simple menu topics.

Call `suggest_topics` with the site name and category to propose topics and their filters. Show the list in plain words and agree it with the person before creating anything. If a topic comes back with no filter, rename it or simplify it. If the aggregator has too few stories for a topic, simplify it.

## Step 2: Google Analytics (in the browser)

Each site needs its own GA4 property and web stream. Do this in the person's signed-in Chrome (no MCP tool does it). **Do it before `launch_site`**: its `ga4` input is required and checked when you call it. (Only on the step-by-step path can you make it while the site is being created, and pass it to `update_site` later.)

1. **Login:** use `accounts@ngcdigital.io`. Chrome defaults to a personal Google login that has no GA accounts, so add `?authuser=accounts@ngcdigital.io` to every analytics.google.com and tagmanager.google.com URL.
2. **Account:** always the **ATL Content Network** GA account (ID `328395426`). The other accounts on that login (AtomicLabs.io, NGC Digital, DAZZR) are not used for these sites.
3. **Create page:** `https://analytics.google.com/analytics/web/?authuser=accounts@ngcdigital.io&r=1#/a328395426p558508368/admin/property/create`. Change the `r=` number on each load (r=1, r=2, ...): if only the part after `#` changes, the page doesn't reload.
4. **Property name:** the bare domain in lowercase, with no www and no https, e.g. `soulgumbo.com`.
5. **Time zone and currency:** United States, Los Angeles time, and US Dollar. Both are already the defaults, so just confirm. **If a site clearly targets another country** (e.g. a French site), ask before using the US defaults.
6. **Next, Business details:** Industry = **Other Business Activity**, Business size = **Small (1 to 10 employees)**. Next.
7. **Business objectives:** tick only **Other business objectives**, then **Create**.
8. **Start collecting data, Web.**
9. **Web stream:** keep the `https://` dropdown and type `www.<domain>`, so the URL is `https://www.<domain>`. Stream name = the bare domain. Leave Enhanced measurement on. **Create & continue.**
10. A "Set up a Google tag" panel opens. Close it; the property is done.
11. **Measurement ID:** find the property ID with the account/property picker (search each domain on its own; check it appears only once, two results mean a duplicate). Open `...#/a328395426p<PROPERTY_ID>/admin/streams/table/`, click the stream, and read the Measurement ID `G-XXXXXXXXXX` at the top right of "Web stream details".
12. **Copy the ID as text, never from a screenshot** (0/O mix-ups). Read it from the page with JavaScript (a `G-[A-Z0-9]+` regex over `document.body.innerText`), and in the same read check that the stream name and URL match the domain.
13. **Give the person plain text, not a table**, one domain per pair of lines:
    ```
    domain.com
    G-XXXXXXXXXX
    ```

**Traps:**
- The first text typed into Property name often doesn't land. Read the input's value back before **Next**, and retype if it's empty.
- **Next** can register before the name, which leaves the form on step 1. Check you're on Business details before picking the industry.
- Locate the dropdown, checkbox, Create button and stream fields again on each screen.
- Google sometimes shows **"Verify it's you"**. You can't do that step: stop and ask the person to verify in Chrome, then continue.
- Never sign in, change account settings or accept terms on the person's behalf.

## Step 3: Launch

Pick one of these:

**A. `launch_site`** (the normal way). It is one background job that takes about 1 to 1.5 hours (the fill waits up to 30 minutes for other article jobs, and the articles up to 45 minutes). Follow it with `get_job`.

Inputs:
- **Required:** `slug`, `site_name`, `vertical` (category), `topics` (4 or 5, with the filters from `suggest_topics`), `ga4` (the `G-` id from Step 2) and `custom_domain`.
- **Optional:** `tagline`, `theme`, `audience`, `tone`, `preferred_days` (1 or 2 different weekdays; default 2 random weekdays), `articles_per_day` (1 or 2; default 1), `company` (ATL or NGC: **leave it out unless the person names one**; the default is no company), `groups` (existing group ids; `ready` is added for you) and `header` (`logo_height`, `logo_height_footer`, `menu_item_font_size`).
- `custom_domain` must already be a Cloudflare zone: call `list_available_zones` first. A domain that isn't one, or is attached to another site, is refused at once.

The steps, in order: create the site → fill the topics (30 to 35 articles, at least 3 per topic) → wait for the articles → **coverage gate** → settings (GA4, header sizes, `ready` added to the site's own groups) → **go-live confirmation** → go live (publish) → attach the domain → verify the live site.

It can stop in two places. **Both work the same way:** `get_job` shows a summary and a `confirm_token` (only to the person who started the job). Then call `resume_job` with `{ job_id, confirm_token }`. The token is single use, lasts 10 minutes and only works for the job's owner; if it expired, call `get_job` again for a fresh one.
1. **Coverage gate.** A topic still has fewer than 3 articles. The summary says which. Handle it as in Step 4, then get a token from `get_job` and call `resume_job` with it. The job checks coverage again; if a topic is still short, the job fails (see below).
2. **Go-live confirmation.** **Show the summary to the person and ask for a clear yes.** Only then get a token from `get_job` and call `resume_job` with it. It publishes (first go-live), attaches the domain and checks the live site.

**Failed or interrupted:** a job that failed (for example a topic still short at the recheck, or the go-live checks failing at the confirmation) or was interrupted is resumed with `resume_job` and the job id, **no token**, once the cause is fixed. Finished steps are not run again, and the site is not created twice. `list_my_jobs` shows the person's last 20 jobs if you lose the id.

**Abandoning a launch:** an open launch (running, or stopped at a gate, however long ago) holds its slug and its domain until it finishes or is cancelled, so nobody can create that slug or launch or attach that domain meanwhile. (An interrupted one stops holding them.) To give up on one, call `cancel_job` with the job id. It works on a job waiting at a gate or interrupted (not one running right now), for the job's owner or an admin. The job ends failed ("Cancelled by <email>") and can't be resumed; the domain is free again. If the launch had already created the site, that site stays (and its slug stays taken), so a new launch for the same domain needs a new slug.

**B. Step by step**, when you need more control: `create_site`, `fill_topics`, `update_site` (GA4, header sizes, company, and groups: **groups replace the whole list**, so read the site's groups with `get_site` first and pass them plus `ready`), `publish_live`, then `list_available_zones` and `attach_domain`, then `verify_live`. Each background tool returns a `job_id` to follow with `get_job`.

## Step 4: Thin topics (dedicated articles)

When a topic is short, check `topic_coverage` for the site, then propose subjects in chat: one clear subject per missing article, written for that topic's section. Get the person's OK, then call `generate_dedicated_article` for each, **one at a time, about 45 seconds apart**, with the topic named so it is tagged to the topic. Check `topic_coverage` again. When every menu topic has at least 3 published articles, get a `confirm_token` from `get_job` and call `resume_job` with the job id and that token (if you used `launch_site`), or carry on.

Check the queue with `queue_status` before generating. Someone may already have a job running for that site.

## Step 5: Go live

If you used `launch_site`, the go-live confirmation in Step 3 covers publish, attach and verify. Otherwise:

`attach_domain` refuses a domain that an open `launch_site` job holds for another site; it names the job's owner, who (or an admin) can cancel it with `cancel_job`.

Go live in this order:

1. `publish_live` first. Ask the person for a yes, call it **without** `confirm_token` (dry run), show the checks, wait for a yes, then call it with the token and poll `get_job`.
   - This is the gated first go-live. The checks (the `ready` group, at least 3 articles per topic, a GA4 id) **block** it. Fix what they report. Don't override a check unless the person says so. The site becomes Ready.
2. Then `attach_domain`. Confirm the domain with the person, call it **without** `confirm_token` for a dry run, show what it will do, **wait for a yes**, then call it with the token and poll `get_job`. It makes the site Live and copies staging to production. A site still in Staging is refused ("Run publish_live on it first").
3. Then `verify_live`. The homepage, one article and one category page should return 200, and the analytics island should carry the GA4 id. Tell the person the result in one line.

Later staging edits on a Live site use `publish_live` again (its checks are information only then).

## Step 6: Backlink redirects

After the site is live, the old domain's backlinks can be redirected to it. Ask the person first.

1. In the person's Chrome (they must already be logged in to Majestic), open **Majestic Site Explorer, Top Pages (Historic)** for the old domain. Keep every URL with at least one referring domain. Read the page text. Be gentle: one page at a time, with pauses. Never log in for them.
2. Call `build_backlink_redirects` with `sites: [{ site, old_urls: [{ url, ref_domains }] }]`. Limits: at most 500 URLs per site, 10 sites per call and 2,000 URLs per call in total (split bigger batches over more calls). Without URLs it falls back to the Wayback list, which is weaker. It runs as a job: poll `get_job`, and if it is interrupted, continue it with `resume_job`.
3. The result has a review list, what was left as 404 on purpose, and the Cloudflare CSV. Summarise it in a few lines.
4. **Save the CSV for the person** as a file on their computer, named like `2026-12-12 <site> cloudflare.csv`. They upload it in Cloudflare (Bulk Redirects, the list, Upload CSV) themselves. **Never post it to Slack.**

## Step 7: Tell the team (Slack)

Only after a clear yes from the person. Post to **#adops-ngc** with **each live site, its topics and its article counts**. Rules:
- No "OPTIONAL" anywhere.
- No mention of Google.
- No publishing days.
- No CSV and no redirect list.

Example:

```
New sites live:
- soulgumbo.com: Music, Culture, Food (34 articles)
```

## If something goes wrong

- A job fails or is interrupted: read its steps with `get_job`, tell the person what failed in one line, and ask before resuming. Resume it with `resume_job` (no token) after the cause is fixed; finished steps don't run again. A failed attach or publish is safe to resume.
- A launch you want to give up on, or one that blocks a slug or domain: `cancel_job` (owner or admin; only a job waiting at a gate or interrupted). If the refusal names someone else's job, ask them or an admin to cancel it.
- A tool is refused for rate limits: wait a minute.
- Something looks off with the site: `site_checks` and `get_site` show its state.
- Anything the runbook covers (wizard traps, 502s, header checks at 1024, 1280 and 1440 px): read `docs/runbooks/new-sites.md`.
