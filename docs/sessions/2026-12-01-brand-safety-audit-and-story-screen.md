# Session: network brand-safety audit, cleanup and story screen (2026-12-01)

**Audit logs:** `docs/audit-logs/2026-12-01-0944-network-brand-safety-audit.md`, `docs/audit-logs/2026-12-01-1510-source-story-brand-safety.md`

## What happened
- Ad partners flagged sites as "Trust Flow low" (muvizz, travelbeautytips) and "brand safety" (wtpop, sciencenewsdesk). Read the partner supply policy (bans MFA, AI boilerplate, fictional authors, vague About pages, gambling; ≤3 ads per viewport).
- AI-classified all 7,785 published articles on 92 sites. Asaf approved deleting 1,931 (brand safety, duplicate copies, broken/thin, sensational framing); deleted on 83 staging branches. Asaf runs Bulk Publish to clean production.
- Majestic: Trust Flow 0 on 91/92 sites; wtpop (ex Chinese lottery/porn site, 8,329 spam referring domains), msmax (adult-parked, forex), tvshowbox (piracy), muvizz (piracy) have toxic histories. Asaf keeps every site and changes partners per site instead.
- Built a 225-URL backlink 301 map (Cloudflare Bulk Redirects CSV) for Michal.
- Pipeline: narrow source-story brand-safety screen + brand-safety writing rules (tests 958 → 977). Not committed — waiting for Asaf's local test.

## Decisions
- Delete rather than retitle; no site is taken off; everything must be brand safe.
- Screen narrow (topics only), fail open, no finished-article check yet.
- No cross-linking between network sites (link-scheme / MFA-network signal).

## Learning notes
- Verification vendors judge page subject, not site type — hard news is unsafe even on a news site.
- Majestic ignores disavow; Trust Flow only rises with links from trusted outside sites. 94% of our backlinks pointed at homepages; the 404 URLs' links were almost all scraper spam.
- Staging branches are full repo copies — delete article files per site branch; production cleanup (KV, Mongo, R2) happens in `publishStagingToProduction`.

## Follow-ups
See `docs/notes.md` → "Brand-safety / MFA follow-ups (from 2026-12-01)" and GitHub issues #266 (About pages) and #267 (ad density). The title/body mismatch (108 articles, 104 from the WordPress migration) is not logged as a bug: no further WordPress migrations are planned.
