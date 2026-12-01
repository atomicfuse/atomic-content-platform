# Audit: Network-wide brand-safety / MFA content audit and cleanup
**Date:** 2026-12-01 09:44 UTC
**Triggered by:** "we need to scan all the sites and sitemaps as you suggested find the stuff that are not compliant and delete them, no need to change the titles - just delete the articles completely. ... i want us to be fully compliant with pubmatic global brand safety guidelines ... the websites should not look like its MFA"
**Session type:** Investigation (then data cleanup, after approval)
**Jira:** None

## Recent context
**Last session:** Article counts / staging banner (2026-07-19) — dashboard counts fix
**Session before:** Six bugs investigation (2026-07-16)
**Open backlog items:** see docs/backlog/
**Relevant to this session:** PubMatic flagged muvizz + travelbeautytips (Trust Flow low) and wtpop + sciencenewsdesk (brand safety). Earlier in this conversation: per-site audit found brand-unsafe titles, off-topic politics, cross-site duplicates (dramadispatch == wtpop for 12 migrated articles), identical About page on every site, expired-domain history (muvizz = ex free-movie streaming site).

## Goal
Scan every live site (git articles + live sitemaps), classify articles against brand-safety / off-topic / cross-site-duplicate criteria, produce a deletion list for approval, then delete approved articles through the normal pipeline path (git + Mongo + KV).

## Pre-flight checks
| Check | Result | Notes |
|-------|--------|-------|
| tsc --noEmit | SKIP | No code changes planned in this phase (data audit) |
| npm test (baseline) | SKIP | No code changes planned in this phase |

## Investigation

### Inventory
- 92 live sites in `dashboard-index.yaml` (main). Extracted `sites/<d>/articles` + `site.yaml` from every `staging/<d>` branch: 7,817 article files, 7,785 `published`.
- Fetched every live `https://<host>/sitemap.xml`: sitemap article URLs == git published articles on every site (only extra URL is the `/amazon` disclaimer page; hypezen/qxnews are topic/aggregator-only). So git is an exact proxy for what is live.

### Cross-site duplicates
- 7-word shingle containment over all published bodies: 324 cross-site pairs at ≥90% overlap (298 groups, 609 articles). Biggest pairs: journeypeaks↔roadsandviews 135, sciencenewslab↔sciencenotesdaily 73, thetastebrief↔wineoceans 50, popnsnap↔wtpop 32, dramadispatch↔popnsnap/wtpop 12 each. 190 of the pairs are migrated (non-AI) WordPress articles; the rest are AI articles copied between sites.
- "Keep earliest" would delete 124/157 on roadsandviews, 71/101 on sciencenotesdaily, 33/66 on thetastebrief; 62 groups tie on date (migrated copies).

### PubMatic policy (research subagent)
- Supply Policy effective 2026-10-07 (pubmatic.com/legal/supply-policy): §3.1 bans copied material, AI-generated boilerplate, fictional authors, dead/undeveloped domains, no engaged audience, traffic-source-targeted properties; §3.2 bans MFA (per Jounce or similar) incl. "AI-generated low-quality content sites with templated UI"; prohibited categories mirror GARM (adult, arms, violence, piracy, hate, military conflict, profanity, drugs, terrorism, gambling, sensitive social issues); §5.2 "Vague 'About Us' pages are not acceptable", real owners must be disclosed; §6.2 brand-safety issues → pause, block, or $0.02 CPM Inventory Quality Fee. No evidence PubMatic uses Majestic Trust Flow officially.

### Classification
- Scratch classifier (`scratchpad/classify.ts`, Claude Opus 5.5, effort low, JSON-schema output) rates risk floor/high/medium/low/none + off_topic + delete/review/keep against GARM floor/high-risk + site vertical/theme. Calibrated on 40 articles (sensible: real crime/politics/serious disease → delete; fictional TV deaths → review; film titles → keep). Full run submitted as Message Batch `msgbatch_01MMTAqPaqmCVZLGrjtHKCsz` (7,785 requests, est. ~$25).
- Found during calibration: gamingnewsalley `boost-your-career-beyond-gaming-with-an-esports-degree-from-university-of-suffolk` has a body about Ethereum, unrelated to its title (migration content corruption).

### Deletion path (verified in code)
- Staging deletion = remove `sites/<d>/articles/<slug>.md` on `staging/<d>` (push triggers staging KV sync). Production cleanup happens on publish: `copySiteTreeToMain` detects files on main missing from staging → `cleanupDeletedArticles` (wizard.ts / review.ts) deletes prod KV `article:<d>:<slug>`, Mongo records (main + staging), R2 image. Bulk Publish modal shows the deletion count and asks for confirmation.

### Results (batch ended, 7,785/7,785 succeeded, 0 errors; 10.4M input + 11.0M cache-read + 0.6M output tokens)
- risk: none 5,408 · low 836 · medium 774 · high 764 · floor 3. Model recommendation: keep 5,801 · review 680 · delete 1,304.
- Off-topic-only "deletes" were largely caused by site themes that don't match what the site publishes (paleobeasts theme = paleontology, content = wine/fitness; womendivision theme = community service, content = health). Those are NOT proposed for deletion — tier D, config problem.
- Final proposal (`docs/test-results/2026-12-01-brand-safety-audit/`): DELETE 1,223 on 77 sites = A brand-safety (high/floor + gambling) 784 · B later duplicate copy 288 · C broken/thin (title/body mismatch, <120 words, spam) 151. REVIEW 1,109 (medium risk or off-topic-but-safe). KEEP 5,453.
- Duplicate rule: keep the earliest-published copy; tie → keep on the site with more published articles.
- Sites gutted by the proposal: stroylab 99/114, roadsandviews 124/157, sciencenotesdaily 71/101, thetastebrief 46/66.
- Content bug found: 105 articles whose body has nothing to do with the title (stroylab 33, gamingnewsalley 7, mindsbit 7, fashionnewsbee 6, …).
- Every site uses one generated author persona with a 404 author page — conflicts with PubMatic §3.1 "fictional authors".

### Majestic Trust Flow (Historic index, bulk check of all 92 domains, 2026-12-01)
- Ranked export: `docs/test-results/2026-12-01-brand-safety-audit/majestic-historic-ranked.csv`.
- Trust Flow is 0 on 91 of 92 sites; muvizz is 3 (topic Computers/Internet). 37 domains are "NotFound": Majestic has no links to them at all. So "Trust Flow low" describes the whole network, not just the two flagged sites.
- wtpop: 8,329 referring domains, 94% Chinese-language, TF 0 / CF 11 — a large spam link profile (expired-domain history), the worst in the network. realpy: refs 100% Chinese. msmax: 44% non-English refs.
- muvizz: 883 referring domains from its streaming-site past, TF 3.
- hypezen: 80,526 links from only 81 domains (sitewide links; source not in our org/group config — check in Site Explorer).
- No site has any link from a trusted source; no EDU/GOV except 6 EDU domains to wtpop (likely spam too).
- wtpop Site Explorer → Ref Domains (Historic) export, 8,329 domains: 83% Chinese-language, 97% TF 0, 41% numeric spam names (81159ka.com 13,535 links, 366333l.com, www878666a.com). Most were first seen 2017–2019 (before we owned the domain); 2,958 still have live links. Titled domains include Macau casino / gambling-mahjong / adult pages and parked domains. Only a handful of real sites (baidu.com etc., 1–9 links each).
- atomiclabs.io: absent from the Historic index; Fresh shows 2 referring domains (revenuebase.ai TF 14, noairlab.ai TF 1). The corporate site has almost no Trust Flow of its own, so links from it would not raise our sites' TF (still useful for owner disclosure).

### Domain histories (Wayback Machine homepage titles before our first article)
- wtpop: 2018 Hong Kong Mark Six lottery-tips site; 2021 Chinese porn site. → take off.
- msmax: 2008 parked "Xxx Resources" domain; 2021 forex/CFD broker. → take off.
- tvshowbox: 2011 "TV Show Download … DVDRip Complete Seasons" (piracy). → take off.
- muvizz: 2010 "Films en Streaming" (French free streaming); 2017–2019 indie VOD platform. → take off.
- Watch: realpy, qxnews (Chinese-held parked "for sale" domains; refs Chinese), giant-savings.co (coupon site, 231 ref domains, later "Digitalflare"), viralsides (2017–18 clickbait listicles).
- Fine: travelnights (hotel bookings), geekytraveler (personal travel blog), roadsandviews (outdoor shop), hypezen (Indian web agency, sitewide footer links), milesandwords, travelbeautytips.
- Many sites (carsnewsmag, sciencenewslab, nflnewsinsider, soccernewsreports, medicalnewscorner, gadgetskoala, wineoceans, tvshowsmag, journeypeaks, paleobeasts, gigsfreaks, womendivision) ran 2018–2024 as "<Topic> News – Your Best <Topic> Source" headline aggregators of other outlets' stories — copied-content history, but few links.

### Backlinked URLs (Majestic Bucket "All Inbound Links", 41 domains, historic) — for a 404→301 idea
- 87,355 backlink rows → 991 distinct target URLs on our sites. Checked each live: 846 return 404, 118 return 200, 27 malformed (Google search-result URLs).
- Of the 846 404s: 779 are old articles from the domains' previous owners (2018–2024 aggregator era); none of them exists on our sites under any slug (0 exact, 0 close matches). 52 are old image/asset/PHP URLs, 15 search/tag/feed URLs.
- Only 254 of the 404 URLs still have a live link (312 referring domains in total), almost all scraper/spam pages (auto-generated "/zvd5iq/"-style pages, recipe "go-out.php" redirect directories, image hotlinks, "Alexa top domain list" pages).
- Only 10 come from sources with Trust Flow ≥ 10 (aasnova.org, antarcticglaciers.org, blogs.aalto.fi, freerepublic.com, ecologyforthemasses.com, geocollnews, yorkcivictrust.co.uk …), 9 of them to old sciencenewslab articles; 6 of those links are still live.
- List: `docs/test-results/2026-12-01-brand-safety-audit/majestic-backlinked-urls.csv`.
- Decision (Asaf): no network-wide 404→301; hand-made map for the trusted-source URLs only. Map written to `docs/plans/2026-12-01-backlink-301-map.md` (5 redirects on sciencenewslab, 5 left as 404), handed to Michal, who is building the worker 301 support.
- Broadened at Asaf's request: all 225 404 URLs with a live backlink (assets/search excluded) matched to the closest safe article per site by Claude Opus 5.5 (`scratchpad/map.ts`, ~1M cached input tokens). Medium-confidence matches only → 38 redirects (incl. the 5 hand-mapped), 187 stay 404; all targets 200. Review list `docs/test-results/2026-12-01-brand-safety-audit/backlink-redirect-map.csv`; map file updated.
- Asaf then asked to redirect the rest too, to the nearest general-topic article. Second, looser pass → all 225 now redirect: 5 hand-picked, 33 close topic, 175 general topic, 12 site pages (FAQ/terms/privacy/contact → our equivalents; 2 utility pages → homepage). All 225 targets 200. Today's worker redirects are keyed by single-segment slug (`redirect:<siteId>:<slug>`, `src/pages/[slug]`), so the old folder paths need a full-path lookup.

## Changes

### Change 1: delete 1,931 articles on staging branches (network repo)
**Approved by Asaf:** tiers A (brand safety) + B (later duplicate copies) + C (broken/thin) + review group E (sensitive framing). Kept: carsnewsmag `car-safety-features-and-the-stories-behind-them` and `car-features-born-by-accident` (both were KEEP anyway). Duplicate groups whose kept copy is itself unsafe lose every copy (41 groups). No site taken off; topics of stroylab/hiddenstorydaily to be changed manually by Asaf.
**What changed:** one commit per site on `staging/<site>` removing `sites/<site>/articles/<slug>.md` — 83 sites, 1,931 files, 0 missing, 0 errors. Main untouched. List: `docs/test-results/2026-12-01-brand-safety-audit/final-delete-list.csv`; per-site commits: `staging-deletion-log.jsonl`.
**Checked first:** no Grid summary belongs to a deleted article; no backlink-redirect target is deleted; only 1 internal link (milesandwords) points at a deleted article.
**Next (Asaf):** Bulk Publish in the production dashboard → `publishStagingToProduction` copies staging→main, deletes prod KV `article:<d>:<slug>`, Mongo records (main + staging) and R2 images; push to main triggers sync-kv to rebuild the article index.

## Decisions

### Decision: classify with an LLM rather than a keyword list
**Alternatives considered:**
1. **Keyword list (as in `brand-safety.ts`)** — free, but hit "Star Wars", "Naked Gun", "Pretty Little Liars" and missed off-topic articles (KFC promo on a drama site).
2. **LLM per article (chosen)** — judges real vs fictional harm and site fit, ~$25 for the whole network via Batch API.
**Chosen approach:** LLM, Opus 5.5 at low effort through the Batch API.
**Trade-offs accepted:** model judgement can be wrong at the margins → "review" tier is reported to the user, not auto-deleted.

### Decision: delete via staging-branch git removal + dashboard Bulk Publish
**Alternatives considered:**
1. **Dashboard UI per site** — vetted path, but ~90 sites × manual selection.
2. **Script calling dashboard server actions locally** — local runs do not reach production Mongo (known split).
3. **Git removal on staging branches, then Bulk Publish in the production dashboard (proposed)** — production cleanup (KV, Mongo, R2) runs through the existing `cleanupDeletedArticles`, with a human confirmation step showing counts.
**Chosen approach:** 3, pending approval.
