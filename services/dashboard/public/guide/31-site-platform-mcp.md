# Site Platform MCP (Claude)

The Site Platform MCP lets you talk to Claude about our sites in plain English, and Claude looks things up or does the work for you in this dashboard. For example: "How are the cat sites doing?" or "Write two new articles for wagnotes."

You need an approved Google account (see **Access & Approved People**). Claude acts as you, with your role.

## Connect Claude desktop or claude.ai

1. Open **Settings**, then **Connectors**.
2. Click **Add custom connector**.
3. Paste this address: `https://sites-platform-e297--atomic.cloudgrid.io/api/mcp`
4. Sign in with your Google account.
5. You will see an **Allow** screen that says "<app> wants to use the Atomic Site Platform as <your email>". Click **Allow**.

On a Team plan, an admin may need to add the connector once for the whole organization.

## Connect Claude Code

1. In the dashboard, go to **Settings**, then **Access**, and find **My MCP tokens (for Claude Code)**.
2. Type a name (for example "My laptop") and click **Create token**.
3. Click **Copy**. The token is shown only once. If you lose it, revoke it and make a new one.
4. In a terminal, run (put your token where it says `<your token>`):

`claude mcp add --transport http site-platform https://sites-platform-e297--atomic.cloudgrid.io/api/mcp --header "Authorization: Bearer <your token>"`

Treat the token like a password. You can revoke it any time on the same page. Tokens expire 90 days after you create them (the table shows the date); make a new one when yours runs out. Viewers can make and revoke their own tokens too.

## What you can ask

Looking things up:

- **list_sites**: "Which sites do we have?"
- **get_site**: "Show me the details for catsfavorites."
- **topic_coverage**: "Which topics does wagnotes cover, and which are thin?"
- **list_articles**: "List the latest articles on catsfavorites. Are any repeated?"
- **queue_status**: "Is anything waiting in the article queue?"
- **site_checks**: "Run the health checks for this site."
- **site_stats**: "How many articles has this site published?"
- **get_job**: "What happened with that job?"
- **recent_activity**: "What have people asked Claude to do lately?"

Doing things:

- **generate_articles**: "Write 3 articles for wagnotes."
- **generate_dedicated_article**: "Write one article about choosing a cat harness."
- **fill_topics**: "Fill the empty topics on this site."
- **delete_article**: "Delete the article about X."

Starting an article job returns right away with a job number. Ask Claude about that job a few minutes later to see how it went.

Setting up and launching sites (see **Setting up and launching sites** below):

- **suggest_topics**, **create_site**, **update_site**, **launch_site**, **resume_job**, **cancel_job**, **list_my_jobs**
- **list_available_zones**, **attach_domain**, **pending_changes**, **publish_live**, **verify_live**
- **vet_domains**, **build_backlink_redirects**, **import_similarweb**

## Setting up and launching sites

Roles: **viewer** can look things up. **Editor** (or admin) can change things. A tool marked "asks for confirmation" is a two-step: Claude first shows what it would do and gets a one-time confirmation code, and only runs when it is called again with that code. Claude should ask you before the second step.

Long jobs (creating a site, attaching a domain, going live, vetting, backlinks) return a job number right away. Claude checks on them with **get_job** until they finish.

**suggest_topics** (editor). Proposes 4 or 5 menu topics for a new site, each with a category and tag filter. A topic whose filter couldn't be found comes back with a note, so you can rename it. Doesn't change anything. No confirmation.

**create_site** (editor). Creates a new site on staging: its settings, dashboard entry and logo, then waits for the staging preview. Runs as a job. Creates queue behind each other on the server, but one at a time is easier to follow. No confirmation, because the site isn't public yet.

**update_site** (editor). Changes settings on a site: company (ATL, NGC or none), GA4 id, groups, category, publishing days (1 or 2 different weekdays) and pace, logo heights and menu font size. Only the fields you give change. **Groups replace the whole list**: to add `ready`, read the site's groups with **get_site** first and pass them plus `ready`. (**launch_site** adds `ready` for you.) No confirmation.

**list_available_zones** (viewer). Lists the Cloudflare domains that can still be attached to a site. No confirmation.

**attach_domain** (editor). Attaches a Cloudflare domain to a site that is already Ready (run **publish_live** first; a site still in Staging is refused) and makes it Live on that domain (registers it, copies the site to production, turns on email routing). It also refuses a domain that an open **launch_site** job holds for another site. **Asks for confirmation:** the first call is a dry run that shows what will happen, the second call (with the code) runs it as a job.

**pending_changes** (viewer). Lists the files changed on a site's staging branch that aren't live yet. No confirmation.

**publish_live** (editor). Takes a site live for the first time, or applies its staging changes to a live site. **Asks for confirmation:** dry run first, then the code, then it runs as a job. For a site's **first** go-live, three checks must pass or it stops: the site is in the **ready** group, every menu topic has at least 3 articles, and a GA4 id is set. For sites that are already Ready or Live, the same checks are shown for information only and never block. An override (recorded in the activity log) is only for the first go-live and only when you explicitly agree.

**verify_live** (viewer). Checks a live site on its own domain: the homepage, the newest article, a topic page and that the analytics tag carries the GA4 id. No confirmation.

**launch_site** (editor). The whole setup as one job, about 1 to 1.5 hours. In order: creates the site, fills its topics (30 to 35 articles, at least 3 per topic), waits for the articles, checks the topic coverage, sets GA4, the header defaults and the **ready** group (added to the site's own groups), and after your go-ahead publishes, attaches the domain and checks the live site.

- **You give it:** the slug, site name, category, 4 or 5 topics, the GA4 id and the custom domain. **Optional:** tagline, theme, audience, tone, publishing days (1 or 2), articles per day (1 or 2), company (only if you ask for one; otherwise the site has no company), extra groups and header sizes.
- **The domain must already be a Cloudflare zone** (Claude checks with **list_available_zones** first). A domain that isn't one, or is attached to another site, is refused at once.
- **Make the Google Analytics property first.** The GA4 id is required when the launch starts. Claude does it in your Chrome and gives itself the `G-` id.

It stops in two places and waits. **Both stops work the same way:** **get_job** shows a summary and a confirmation code (only to the person who started the job), and Claude continues with **resume_job** and that code. The code works once, for 10 minutes, and only for the job's owner.

- **Short topics.** If a topic still has fewer than 3 articles, Claude adds dedicated articles with **generate_dedicated_article**, then continues with the code. If a topic is still short after that, the job fails.
- **Go-live confirmation.** Claude shows you the summary and asks; only if you say yes does it continue with the code.

A job that failed (for example, short topics or a failed go-live check) or was interrupted is continued with **resume_job** without a code, once the cause is fixed.

A launch that is running or waiting at a stop **holds its slug and its domain** until it finishes or is cancelled: nobody else can create that slug, or launch or attach that domain, meanwhile. The refusal names the job's owner.

**resume_job** (editor; the job's owner or an admin). Continues a job that failed, was interrupted, or is waiting at a stop, without redoing finished steps. At a stop it needs the confirmation code from get_job, which only the owner gets.

**cancel_job** (editor; the job's owner or an admin). Ends a job that is waiting at a stop or was interrupted (not one running right now), for good: it fails with "Cancelled by <email>" and can't be resumed. Use it to abandon a launch, which frees its domain. A site the launch already created stays, so a new launch for that domain needs a new slug.

**list_my_jobs** (viewer). Shows your last 20 jobs and their state. No confirmation.

**vet_domains** (editor). Checks up to 20 domains before you buy them (free to register, blacklists, archive history, homepage titles) and gives each BUY, BUY with a note, or AVOID, plus text ready for Slack. Runs as a job of about 3 minutes a domain (20 domains take about an hour), longer while another vetting job or backlinks run is using the Wayback Machine, since they share one pace. An interrupted vetting job is continued with **resume_job**. Pass the Majestic data Claude read in your browser (Trust Flow, last title, spam link texts); **without it a domain is never a plain BUY**. The dashboard never logs in to ExpiredDomains or Majestic; that is always your own Chrome. No confirmation.

**build_backlink_redirects** (editor). For a live site, turns its old backlink URLs into checked 301 redirects and a CSV for Cloudflare Bulk Redirects. Runs as a job. At most 500 URLs per site, 10 sites per call and 2,000 URLs per call. It changes nothing in Cloudflare: **you upload the CSV yourself**, and it is never posted to Slack. No confirmation.

**import_similarweb** (editor). Imports a Similarweb export (CSV) into the dashboard's Similarweb column. No confirmation.

Two skills help Claude do this well: **new-site** (domain to live site) and **domain-vetting** (finding and vetting domains). They live in the repo under `tools/skills/`. The rules behind them are in the runbook `docs/runbooks/new-sites.md`.

## Safety

- **delete_article first shows what will be deleted; Claude's app asks you to approve the delete before it runs.**
- **Everything is logged.** Every request is recorded with who asked, which tool, and whether it worked. Admins can see the latest 100 under **Settings, then Access, then Recent MCP activity**. When you ask Claude for **recent_activity**, non-admins see only their own calls. Records are kept for 180 days.
- **Article jobs have a limit.** A site can have at most 2 article jobs waiting or running, and at most 40 articles queued at a time. Claude tells you when you hit it; wait for the jobs to finish.
- **Going live and attaching a domain always ask first.** See the sections above.

## When someone leaves

An admin can cut a person off on **Settings, then Access**:

- **Block them.** Add their email with the role **Blocked (no access)**. This works for @atomiclabs.io accounts too. They lose all access, including Claude/MCP, within a minute. Bootstrap admins (set in the server settings) can't be blocked, and you can't block yourself.
- **Revoke their MCP tokens.** Click **Revoke all MCP tokens** on their row, or type their email under **Revoke a person's MCP tokens** if they have no row. Their Claude connections and personal tokens stop working straight away. Without a block they could connect again, so do both when someone leaves.

## Testing locally

The Claude desktop and claude.ai connector can't reach `localhost`: claude.ai's servers make the connection, not your computer. To test a local dashboard (`grid dev`), use Claude Code instead:

- **With a personal token:** create a token on your local dashboard's Access page, then run `claude mcp add --transport http site-platform-local http://localhost:3000/api/mcp --header "Authorization: Bearer <your token>"`. Use your local dashboard's port if it isn't 3000.
- **With sign-in:** add the local address without a header. Claude Code signs in through the loopback OAuth flow, which opens your browser on the local dashboard.

In local dev the article queue may not be reachable (the dashboard's Redis isn't the pipeline's). Claude then says so; set `REDIS_URL=redis://localhost:6379` or try in production.
