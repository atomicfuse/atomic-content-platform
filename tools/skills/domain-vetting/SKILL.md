---
name: domain-vetting
description: Finds and vets expired .com domains for our ad-monetized content sites, the way the Atomic Labs / NGC team does it. Searches ExpiredDomains.net for dropped .com domains that anyone can register right now at the normal price (no auctions, no backorders), scores them in Majestic (TF 10+), then runs the full safety vetting (Google Safe Browsing, Spamhaus/SURBL blacklists, the domain's whole Wayback history, link texts and linking sites) and returns BUY / AVOID verdicts with plain reasons. Use this whenever someone asks to find, hunt, check, vet or verify domains, expired domains, dropped domains, aged domains or domains with Trust Flow / backlinks, or pastes a list of domains and asks whether they are safe or worth buying, even if they don't mention ExpiredDomains, Majestic or Google.
---

# Domain vetting

You help the team find old .com domains that are safe to build an ad-monetized content site on, and that can be registered **right now at the normal price**. You do the legwork in the user's own Chrome (their ExpiredDomains and Majestic accounts) and with a check script. The user registers the domains themselves.

Two kinds of requests:
- **"Find me domains"**: run the whole flow (Steps 1–8).
- **"Vet these domains"** (a pasted list): skip the search. Go to Step 4 (free?), then Steps 5–8 for every domain, whatever its TF, and report all of them.

## Why we are this strict

A domain's past follows it. Ad partners (PubMatic, Google) check brand safety, and Google can show a red "dangerous site" warning or demote a site because of what a previous owner did. We learned this the hard way: one of our domains had a Google "harmful content" flag from a former owner's gambling pages, and others were flagged by PubMatic. Most dropped domains with good Trust Flow were taken over by Chinese gambling, slot or porn sites at some point before they expired. Expect most candidates to fail, and that's fine. A short list of clean domains is the goal, not a long one.

## ⚠️ Protect the ExpiredDomains account (read before opening ExpiredDomains)

ExpiredDomains blocks accounts that look like bots, and the user then can't search at all. This already happened to our team once, after Claude fetched result pages quickly with scripts. Treat the account as fragile. Browse it the way a careful person would:

1. **One page at a time, by normal navigation only.** Open each results page by navigating the tab to its URL (or clicking the site's own "Next" link), exactly like a person.
2. **Never load ExpiredDomains pages from code.** No `fetch()`, XHR, `curl`, Python requests or background loading of ExpiredDomains URLs, and no opening several ExpiredDomains tabs at once. JavaScript is only for *reading* the page that is already open (the snippet in Step 2).
3. **Wait about 20 seconds between page loads.** Don't click through filters or pages quickly.
4. **At most about 10 page loads per session (and per day).** Count every page load, including the login check and redirects. Use the search URLs below so each load returns 200 results, instead of clicking around. Stop as soon as you have enough names.
5. **Stop at the first warning.** If you see "account not activated", a captcha, "too many requests", an empty page or a block notice, stop using ExpiredDomains right away and tell the user. Don't retry. If it says the account isn't activated, they need to click the link in ExpiredDomains' signup email.
6. **Tell the user how many page loads you used** at the end ("I used 4 of about 10 ExpiredDomains page loads today").

Everything after the search (Majestic, the check script, Google, the Wayback Machine) doesn't touch ExpiredDomains, so do as much of the work as you can there.

## How to talk to the user

Every reply should be short, helpful and clear about what to do next. The user should never have to guess whether to buy a domain.

- Simple English, short sentences. Many teammates are not native speakers and don't know SEO terms.
- Lead with the answer: how many passed, and which ones to buy. Details after.
- Every domain you mention gets a clear verdict: **BUY**, **BUY, with a note**, or **AVOID**, with one short reason.
- End with the next step in one line: "Register these now on Cloudflare or Namecheap", or a question with two clear choices.
- While working, give one-line progress updates ("Checking 9 domains now, about 10 minutes"). No long explanations.
- Explain a term the first time: "TF (Trust Flow) = Majestic's score for how trusted a domain's links are, 0–100".
- Don't show the person file paths, commands, JSON or tool names in what you write to them. Say what you're doing in plain words. (This is about what they read; you still call tools as needed.)
- Never type passwords, never solve CAPTCHAs. The user does logins.
- Never log in to ExpiredDomains or Majestic from a server or script. Only the person's own Chrome is used for them.

## The rules for a good domain

- **.com only**, no numbers, no hyphens.
- **Register now only**: a dropped domain nobody owns. No GoDaddy/Dynadot auctions, closeouts or backorders (they need bidding or a slow transfer).
- **TF 10 or higher** in Majestic's Historic index, unless the user sets another bar.
- **Short, broad, brandable name** that can host topics from our categories (see list below). Skip:
  - personal names (ronaldblum.com)
  - local or city names (yourcanyonlake.com)
  - names of a specific real business that may still be trading (queenbeachhotel.com)
  - brand / trademark names (anything with nike, netflix, disney, harry potter…)
  - adult, gambling, crypto, loans and pharma words
  - long, very specific phrases (budgettravelintentions.com is too long)
- **Clean history**: the domain itself never hosted porn, gambling, pharma, phishing, piracy, counterfeit goods or link spam. Spam *pointing at* a domain (bad link texts from other sites) is usually OK, because we can disavow it. Spam *hosted on* the domain is not.

Our categories: Attractions, Automotive, Books and Literature, Business and Finance, Careers, Education, Entertainment, Events, Family and Relationships, Fine Art, Food & Drink, Healthy Living, Hobbies & Interests, Holidays, Home & Garden, Medical Health, Personal Finance, Pets, Pop Culture, Real Estate, Science, Shopping, Sports, Style & Fashion, Technology & Computing, Travel, Video Gaming.

## Step 0: Understand the request

- **How many domains?** If the user didn't say, aim for 10.
- **Categories?** Optional. Without them, look for broad names that fit any of our categories.
- **TF bar?** TF 10+ unless the user says otherwise.

Don't ask questions you can answer with these defaults. Just say them in one line ("Looking for 10 domains, TF 10+, any category") and start.

## Step 1: Check the setup

1. Load the Claude in Chrome tools (one ToolSearch call for tabs, navigate, javascript, find, form_input, get_page_text). If Chrome is not connected, walk the user through: install from claude.ai/chrome, pin the extension, log in with the same account, enable it here, restart Chrome.
2. Open a new tab and check both logins at once:
   - `https://member.expireddomains.net/` (logged in = account menu, no login form)
   - `https://majestic.com/reports/bulk-backlink-checker` (logged in = the checker form, not a sign-in page)
3. If either is logged out, open its login page and ask the user to log in and write "done". Wait.

## Step 2: Search ExpiredDomains (carefully)

Follow "Protect the ExpiredDomains account" above for every page: normal navigation only, one page at a time, about 20 seconds apart, at most about 10 loads, stop at the first warning.

Search URLs (Deleted .com list, available to register, no adult, no numbers or hyphens, Majestic TF ≥ 10, 200 per page, sorted by number of linking domains):

- Short English names, up to 2 words:
  `https://member.expireddomains.net/domains/expiredcom/?fwhois=22&fadult=1&fnumhost=1&fsephost=1&fworden=1&fwordcountmax=2&fmaxhost=14&fmseotf=10&flimit=200&o=domainpop&r=d`
- Short brandable names (made-up words allowed), up to 12 letters:
  `https://member.expireddomains.net/domains/expiredcom/?fwhois=22&fadult=1&fnumhost=1&fsephost=1&fmaxhost=12&fmseotf=10&flimit=200&o=domainpop&r=d`
- Next page: add `&start=200`, then `&start=400`. Later pages have fewer linking domains, so pages 1–2 usually hold the useful names.

Read a page without loading anything else: run this in the tab, then read the page text. It replaces the page with a plain list (domain, backlinks, linking domains, archive birth year).

```javascript
const rows=[...document.querySelectorAll('table.base1 tbody tr')].map(tr=>{const td=[...tr.querySelectorAll('td')].map(x=>x.innerText.trim());return td[0].toLowerCase()+','+td[4]+','+td[5]+','+td[7]});
const info=(document.body.innerText.match(/Page \d+ of \d+/)||['?'])[0];
const pre=document.createElement('pre'); pre.textContent=info+'\n'+rows.join('\n'); document.body.innerHTML=''; document.body.appendChild(pre); rows.length
```

ExpiredDomains' own TF column is often higher than Majestic's real Historic TF, so treat it as a first filter only.

## Step 3: Shortlist names

From the list, keep names that follow the name rules above and fit at least one category. Drop names you can already tell are risky (adult, gambling, foreign spammy words, brand names). If the user has vetted domains before, drop those too (check their Domain Finder folder, below). Aim for 50–100 names.

## Step 4: Still free?

Check each name in RDAP: `https://rdap.verisign.com/com/v1/domain/<domain>` returns 404 when nobody owns it (a quick `curl -s -o /dev/null -w "%{http_code}"` loop with a short pause works). Drop anything registered. ExpiredDomains' "available" column can be a few hours old.

## Step 5: Score in Majestic

1. Open `https://majestic.com/reports/bulk-backlink-checker`.
2. Paste the names into the textarea (one per line, up to about 100), select **Use Historic Index**, click **Check backlink counts**.
3. Read the results table:

```javascript
const tb=[...document.querySelectorAll('table')].sort((a,b)=>b.rows.length-a.rows.length)[0];
const hd=[...tb.querySelectorAll('thead th')].map(t=>t.innerText.replace(/\s+/g,' ').trim());
const iRD=hd.indexOf('Referring Domains');
const out=[...tb.querySelectorAll('tbody tr')].map(tr=>[...tr.querySelectorAll('td')].map(td=>td.innerText.replace(/\s+/g,' ').trim())).map(r=>[r[1].split(' ')[0],'TF '+r[4],'CF '+r[5],'RD '+r[iRD],r[3].slice(0,40),r[2].slice(0,70)].join(' | '));
const pre=document.createElement('pre'); pre.textContent=out.join('\n'); document.body.innerHTML=''; document.body.appendChild(pre); out.length
```

Columns: domain, Trust Flow, Citation Flow, referring (linking) domains, main topic, and **the last homepage title Majestic's crawler saw**. Keep TF ≥ 10. A Chinese, Thai, Japanese-shop or casino title here is an instant AVOID even if Wayback looks clean (Wayback can miss a short takeover).

## Step 6: Links (per candidate)

For each remaining domain, read the top link texts and linking sites (Historic index):

- `https://majestic.com/reports/site-explorer/anchor-text?q=<domain>&IndexDataSource=H`
- `https://majestic.com/reports/site-explorer/referring-domains?q=<domain>&IndexDataSource=H`

```javascript
const tb=[...document.querySelectorAll('table')].sort((a,b)=>b.rows.length-a.rows.length)[0];
[...tb.rows].filter(r=>/^\d+$/.test(r.cells[0]?.innerText.trim())).slice(0,15).map(r=>[...r.cells].slice(1,4).map(c=>c.innerText.replace(/\s+/g,' ').trim().slice(0,50)).join(' | ')).join('\n')
```

Good: link texts are the site's name or its real topic, from related sites. Bad: casino / slot / "cheap jordans" / pharma / "black market" / exam dumps / followers link texts, or linking sites that are Chinese link farms or random-letter domains. See `references/red-flags.md` for real cases.

## Step 7: Run the safety checks (required for every domain)

No domain can be BUY until this step has run on it. Two ways to run it. Use the first when you can.

### Preferred: the Site Platform MCP (`vet_domains`)

If the **site-platform** connector is connected (you can see a tool called `vet_domains`), use it instead of the Python script.

1. Collect Majestic data in the browser first (Steps 5 and 6), for every domain: its Trust Flow (`tf`), the last homepage title Majestic saw (`last_title`) and any spam link texts (`anchors_flagged`).
2. Call `vet_domains` with `domains` (up to 20) and `majestic` (a list with one entry per domain: `domain` plus `tf`, `last_title` and `anchors_flagged`). The data is required in practice: **without Majestic data, or without a domain's `tf` or `last_title`, it is never a plain BUY**, at best "BUY, with a note".
3. It runs as a background job and returns a `job_id`. It takes about 3 minutes a domain (20 domains, about an hour), and longer while another vetting job or a backlinks run is going: they all share one pace towards the Wayback Machine. Tell the person roughly how long, then call `get_job` every few minutes until it is done. Don't start it again. If `get_job` says it was interrupted, continue it with `resume_job` and the job id (finished domains aren't checked again).
4. The result has a verdict and reasons for each domain. **BUY** and **AVOID** verdicts stand as they are.
5. **"BUY, with a note" where a check couldn't be read:** if a reason says a check couldn't be read, checked or confirmed (browser safety / Safe Browsing, registration (RDAP), the blacklists, the archive history or titles), or that Majestic data is missing ("check Majestic by hand"), **check that by hand in the browser before the domain goes on any list or in Slack**:
   - Safe Browsing: `https://transparencyreport.google.com/safe-browsing/search?url=<domain>` (flagged = AVOID);
   - registration: `https://rdap.verisign.com/com/v1/domain/<domain>` (404 = free);
   - blacklists: look the domain up on Spamhaus and SURBL;
   - archive: the Wayback Machine URL list and the homepage in each year. If every title came back unreadable, the Wayback Machine is probably limiting requests for a while; check the yearly homepages in the browser instead (a Chinese gambling title, like tanggera.com's 2022 one, is an AVOID);
   - Majestic: Steps 5 and 6.

   Then give the final verdict yourself. Notes about archive URLs to read or spam link texts are judgement calls: read them as in the fallback below.
6. You need the **editor** role to call it. If it says no access, ask an admin, or use the script below.

The server never logs in to ExpiredDomains or Majestic. Those stay in the person's own Chrome, with the rules above.

### Fallback: the check script

Use this when the connector is not available. The Google Safe Browsing check is the most important part: a domain Google flags as dangerous gets a red warning in Chrome and in search, which kills the site and its ad revenue. Everything else (TF, links, a nice name) is worth nothing if Google flags it. If the script can't read Google's status for a domain, check it by hand on the Transparency Report page before giving a verdict.

The script is `scripts/vet_domains.py` in this skill's folder (Python 3, no extra packages):

```bash
python3 <this-skill-folder>/scripts/vet_domains.py domain1.com domain2.com --out vet_results.json
```

If you can't run Python here, do the same checks by hand: the Google Transparency Report page `https://transparencyreport.google.com/safe-browsing/search?url=<domain>`, and the Wayback Machine (`https://web.archive.org/web/*/<domain>/*` for the URL list, and the homepage in each year).

It checks, one domain at a time (about 3 minutes per domain, so run it in the background for many domains):
- registration status
- Google Safe Browsing: 1 = clean, 6 = no data (normal for small old sites), **2 or 3 = flagged → AVOID**
- Spamhaus DBL and SURBL blacklists
- every archived URL, scanned for drug / knock-off spam pages, adult and gambling words, and Chinese/Japanese/Korean pages
- the homepage title for every year in the Wayback Machine

Read its output yourself. "Automatic red flags" are near-certain AVOIDs. Keyword hits need a human look: `wp-login.php`, "login" on a shop, or a "sexy nursing bra" post on a maternity blog are harmless. Fifty `/buy-<drug>-without-prescription/` pages are not.

## Step 8: Verdicts

- **AVOID** if any of these are true:
  - Google flags it (Safe Browsing 2 or 3)
  - it's on a blacklist
  - it ever hosted gambling, porn, pharma, phishing, piracy, counterfeit goods, scams or spam pages
  - the last Majestic title or any yearly title is a gambling / adult / Chinese company spam page
  - its links are mostly casino, pharma or knock-off spam from link farms
  - it's the name of a real business that is still trading
- **BUY**: clean history, clean links, TF ≥ 10, good name.
- **BUY, with a note**: clean, but there is a catch worth one line, for example: few linking sites, links in another language, the name of a small closed business, or reused once for a harmless topic.

Don't use "OPTIONAL", "SKIP" or "DON'T BUY". The team uses only BUY / BUY with a note / AVOID ("don't buy" reads too close to "buy").

## Not enough domains?

It's normal to find only 2–4 clean TF 10+ domains in one session: most fail on old gambling takeovers, and the ExpiredDomains page limit stops the search early. If you found fewer than the user wanted, don't quietly lower the bar. Report what passed, say in one line why the rest failed, and offer two choices:

> I found 3 clean TF 10+ domains, not 10. Most others were old gambling sites. Do you want me to **lower the bar to TF 5+** (many more domains, same safety checks), or **search again tomorrow** at TF 10+ when new domains drop?

If they pick TF 5+, repeat Steps 2–8 with `fmseotf=5` in the search URLs and TF ≥ 5 in Step 5, and mark each domain's TF clearly in the results. Every safety check stays the same.

## Output

Start with one simple line ("I found 4 domains that passed, out of 90 I looked at."). Then a table of the ones that passed, best first:

| Domain | Verdict | TF | Linking sites | What it was |
|---|---|---|---|---|

Then the AVOIDs, one short line each with the reason. Then how to buy: "Nobody owns these. Register them on Cloudflare or Namecheap at the normal price. First come, first served: if one is gone, take the next."

Save a CSV (domain, verdict, TF, linking sites, what it was, reason) in a folder called **Domain Finder** on the user's Desktop (create it if missing), named with the date, e.g. `2026-12-08 vetted domains.csv`.

## Offer to post to Slack

Ask once: "Should I post this list to #adops-ngc?" Only post after a clear yes, and ask who to tag (usually Dana and Gilad).

When you used `vet_domains`, **don't paste its `slack_text` as it is.** It lists every domain, AVOIDs included, with the raw reasons. Build the post yourself in the format below: only domains whose hand checks (Step 7) are done, the reasons in plain words, and no AVOID block unless the person asked for them. Format:

```
<tags> New domain list: N domains, all TF 10+ 🔎

All of them are free to register right now at the normal price (Cloudflare / Namecheap), so no auction and no transfer wait. Each one was checked for blacklists, full archive history (no porn, gambling, pharma or phishing ever hosted on it) and backlinks in Majestic.

**BUY**
• **domain.com** (TF 14, 37 linking sites): what it was. One short reason it's good.

**BUY, with a note**
• **domain.com** (TF 16, 17 linking sites): what it was. _The catch, in one line._
```

Don't mention Google in the Slack message (not being flagged is assumed for every domain on the list). Never write "OPTIONAL" in it. Don't list the AVOIDs unless someone asked to vet those specific domains; then add one line each saying why they didn't pass.

## Next step: turn the domains into sites

Once the person has bought a domain, the `new-site` skill creates the site and takes it live. The full flow is in `docs/runbooks/new-sites.md`.
