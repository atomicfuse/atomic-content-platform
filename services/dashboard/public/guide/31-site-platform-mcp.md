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

## Safety

- **delete_article first shows what will be deleted; Claude's app asks you to approve the delete before it runs.**
- **Everything is logged.** Every request is recorded with who asked, which tool, and whether it worked. Admins can see the latest 100 under **Settings, then Access, then Recent MCP activity**. When you ask Claude for **recent_activity**, non-admins see only their own calls. Records are kept for 180 days.
- **Article jobs have a limit.** A site can have at most 2 article jobs waiting or running, and at most 40 articles queued at a time. Claude tells you when you hit it; wait for the jobs to finish.
- Creating a new site and taking it live are not available yet. They come in a later phase.

## When someone leaves

An admin can cut a person off on **Settings, then Access**:

- **Block them.** Add their email with the role **Blocked (no access)**. This works for @atomiclabs.io accounts too. They lose all access, including Claude/MCP, within a minute. Bootstrap admins (set in the server settings) can't be blocked, and you can't block yourself.
- **Revoke their MCP tokens.** Click **Revoke all MCP tokens** on their row, or type their email under **Revoke a person's MCP tokens** if they have no row. Their Claude connections and personal tokens stop working straight away. Without a block they could connect again, so do both when someone leaves.

## Testing locally

The Claude desktop and claude.ai connector can't reach `localhost`: claude.ai's servers make the connection, not your computer. To test a local dashboard (`grid dev`), use Claude Code instead:

- **With a personal token:** create a token on your local dashboard's Access page, then run `claude mcp add --transport http site-platform-local http://localhost:3000/api/mcp --header "Authorization: Bearer <your token>"`. Use your local dashboard's port if it isn't 3000.
- **With sign-in:** add the local address without a header. Claude Code signs in through the loopback OAuth flow, which opens your browser on the local dashboard.

In local dev the article queue may not be reachable (the dashboard's Redis isn't the pipeline's). Claude then says so; set `REDIS_URL=redis://localhost:6379` or try in production.
