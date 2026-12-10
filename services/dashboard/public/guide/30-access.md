# Access & Approved People

The dashboard is behind a Google login. This page (Settings, then **Access**) controls who gets in. Only admins can open it.

## Who can sign in

- Anyone with an **@atomiclabs.io** Google account signs in as an **editor**, with no setup.
- Anyone else must be added to the approved list on the Access page.
- Sign-in is **Google accounts only**. There are no passwords.
- The bottom of the sidebar shows who you are signed in as, with **Sign out**.

## Roles

| Role | Can do |
|---|---|
| Admin | Everything, including this Access page |
| Editor | Day-to-day work: sites, articles, settings |
| Viewer | Look only |

Roles (for example viewer = look only) take effect once the lock is in **enforce** mode. In log mode nobody is restricted; a viewer's attempt to change something is only recorded (shown as "view-only" in the report).

A role set on the list wins over the default. Emails listed in the server setting `DASHBOARD_ADMIN_EMAILS` are always admins; they show on the page as read-only.

## Adding and removing people

Type the email, pick a role (editor by default) and click **Add**. Removing someone who isn't an @atomiclabs.io address cuts their access within a minute. Removing an @atomiclabs.io person only resets them to editor: everyone with an @atomiclabs.io Google account can always sign in. You can't remove yourself, and you can't remove or downgrade the last admin.

## The login lock and its report

The **Login lock** panel at the top shows the mode and two lists:

- **Would have been blocked (last 3 days):** who tried to use the dashboard without being approved, what they asked for and how many times. In log mode nobody is actually blocked; this is the preview of what enforce would do.
- **Signed in OK:** everyone who has signed in. Use it to check that the whole team has tried the login before you enforce.

Anyone with an email who is not approved gets an **Approve** button, including people whose sign-in was refused (shown as "Tried to sign in, not approved"). It only fills in the Add form below. Nothing is approved until you click **Add**.

Switch to enforce only after a few days with no real people in the "would have been blocked" list.

## Before deploying

**Important, before the login lock is deployed at all (even in log mode):**

- **Set `AUTH_URL`** to the public dashboard address, `https://sites-platform-e297--atomic.cloudgrid.io`. Without it, sign-in sessions fail in production and signed-out people can be sent to a wrong address.
- **Give a service token to anyone who calls the dashboard APIs with curl or a script** (for example the Similarweb import or the backfill helpers). Add `name:token` to `DASHBOARD_SERVICE_TOKENS` and have them send `Authorization: Bearer <token>`. Without one, their calls are refused once the lock is enforced.

## How to undo it

There are two levers:

1. **Pause** (instant): click **Pause login lock** on the Access page. While paused, nobody is blocked, even in enforce mode. It takes effect within about 30 seconds and needs no deploy. Click **Resume** to turn the lock back on.
   If the database doesn't answer, the page shows **Pause: unknown (couldn't check the database)** and offers both **Pause** and **Resume**. While the database is down the lock lets people in. If a Pause or Resume click can't be saved, you see "Couldn't save. The database didn't answer, so the lock is unchanged. Try again."
2. **`AUTH_GATE_MODE=off` plus a restart:** the deeper undo. Set the environment variable `AUTH_GATE_MODE` to `off` and restart the dashboard. The lock is then fully disabled and no requests are checked.

If the lock itself ever has an error, it lets the request through rather than locking people out.
