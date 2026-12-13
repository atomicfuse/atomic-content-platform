import { z } from "zod";
import { getDashboardIndex } from "@/lib/db/dashboard-index";
import { attachCustomDomainCore, getAvailableZonesCore } from "@/lib/site-domain";
import type { ExtraHostnamesReport } from "@/lib/extra-hostnames";
import type { DashboardSiteEntry } from "@/types/dashboard";
import { defineTool, UserError, type McpCtx, type ToolRegistrar } from "../define-tool";
import { findSite, normalizeDomainInput, normalizeSiteInput } from "../site-id";
import { CONFIRM_FAILED, createConfirm, useConfirm } from "../confirm";
import { registerJobKind, startJob, type JobHandle } from "../jobs";
import { LOCK_BUSY_MESSAGE, withLock } from "../locks";
import { LOCK_BUSY_IN_JOB, SITE_CREATE_LOCK, SITE_CREATE_LOCK_TTL_MS, SITE_CREATE_LOCK_WAIT_MS } from "../lock-names";
import { heldByOpenJob, openLaunchFor } from "./create";

const SITE_HELP = "Site slug, e.g. wagnotes";
const DOMAIN_HELP = "The domain to attach, e.g. wagnotes.com (a zone from list_available_zones)";
const JOB_KIND = "attach_domain";

// ---------------------------------------------------------------------------
// list_available_zones
// ---------------------------------------------------------------------------

const listAvailableZones = defineTool({
  name: "list_available_zones",
  description:
    "List the Cloudflare zones that can be attached to a site: active, not attached to another site, not blacklisted and not hidden.",
  minRole: "viewer",
  perMinute: 60,
  input: {},
  run: async () => {
    const zones = await getAvailableZonesCore();
    return { zones: zones.map((z) => ({ domain: z.domain, zone_id: z.zoneId })) };
  },
});

// ---------------------------------------------------------------------------
// attach_domain
// ---------------------------------------------------------------------------

export interface AttachInput {
  site: string;
  domain: string;
  zone_id: string;
}

export interface AttachResult {
  attached: true;
  site: string;
  domain: string;
  status: "Live";
  /** www. on the worker and en. on a cf-static-mkt Pages project (absent in jobs from before them). */
  extra_hostnames?: ExtraHostnamesReport;
}

function sameDomain(a: string | null, b: string): boolean {
  return a !== null && normalizeSiteInput(a) === b;
}

function alreadyAttachedElsewhere(domain: string, site: string): string {
  return `${domain} is already attached to ${site}. Detach it from ${site} in the dashboard first.`;
}

/** The site that has `domain` attached, if any. */
async function domainHolder(domain: string): Promise<string | null> {
  const index = await getDashboardIndex();
  return index.sites.find((s) => sameDomain(s.custom_domain, domain))?.domain ?? null;
}

/** Refuse a domain that is already attached to a site (used where the site doesn't exist yet). */
export async function checkDomainNotAttached(domain: string): Promise<void> {
  const holder = await domainHolder(domain);
  if (holder) throw new UserError(alreadyAttachedElsewhere(domain, holder));
}

/** The checks made before both the dry run and the confirmed call; returns the site entry. */
async function checkAttachable(site: string, domain: string, callerEmail: string): Promise<DashboardSiteEntry> {
  const entry = await findSite(site);
  if (!entry.staging_branch) {
    throw new UserError(
      `${entry.domain} has no staging branch, so a domain can't be attached to it. Finish creating the site in the dashboard first.`,
    );
  }
  if (entry.domain.includes(".")) {
    throw new UserError(
      `${entry.domain} is named after a domain, so attach_domain can't attach one to it. Use the dashboard instead.`,
    );
  }
  // The go-live checks (topics, GA4, ready group) run in publish_live's first go-live,
  // which takes the site Staging → Ready. Attaching makes it Live, past that gate.
  if (entry.status === "Staging") {
    throw new UserError(
      `${entry.domain} hasn't been through the go-live checks yet. Run publish_live on it first, then attach the domain.`,
    );
  }
  const holder = await domainHolder(domain);
  if (holder === entry.domain) {
    throw new UserError(
      `${domain} is already attached to ${entry.domain}. If an earlier attach_domain job stopped, resume it with resume_job.`,
    );
  }
  if (holder) throw new UserError(alreadyAttachedElsewhere(domain, holder));
  // An open launch for another site will attach this domain after its go-live confirmation.
  const launch = await openLaunchFor(domain);
  if (launch && launch.input.slug !== entry.domain) {
    throw heldByOpenJob(`${domain} is being launched onto ${launch.input.slug}`, launch, callerEmail);
  }
  // attachCustomDomainCore would replace it and leave the old one registered on Cloudflare.
  if (entry.custom_domain) {
    throw new UserError(
      `${entry.domain} already has ${entry.custom_domain} attached. Detach it in the dashboard first.`,
    );
  }
  return entry;
}

/** The zone id comes from Cloudflare by name, so it can't be typed wrong. */
export async function zoneIdFor(domain: string): Promise<string> {
  const zones = await getAvailableZonesCore();
  const zone = zones.find((z) => z.domain.toLowerCase() === domain);
  if (!zone) throw new UserError(`${domain} isn't an available Cloudflare zone. Add it to Cloudflare first.`);
  return zone.zoneId;
}

/** The core's own clash error, as a message for the person. */
const CORE_CLASH = /^Custom domain "([^"]+)" is already attached to site "([^"]+)"\.$/;

/**
 * The body of an `attach` step (attach_domain's job and launch_site's). A
 * failed or interrupted step re-runs in full on resume, and it always runs the
 * core again: the core marks the index Live BEFORE the Cloudflare registration
 * and the prod KV put, so "Live" in the index doesn't prove the domain serves.
 * Every side effect of attachCustomDomainCore on the same site is safe to repeat.
 */
export async function attachDomainUnderLock({ site, domain, zone_id }: AttachInput): Promise<AttachResult> {
  let extras: ExtraHostnamesReport;
  try {
    ({ extras } = await withLock(SITE_CREATE_LOCK, SITE_CREATE_LOCK_TTL_MS, () => attachCustomDomainCore(site, domain, zone_id), {
      waitMs: SITE_CREATE_LOCK_WAIT_MS,
    }));
  } catch (err) {
    if (err instanceof UserError && err.message === LOCK_BUSY_MESSAGE) throw new UserError(LOCK_BUSY_IN_JOB);
    const clash = err instanceof Error && !(err instanceof UserError) ? CORE_CLASH.exec(err.message) : null;
    if (clash?.[1] && clash[2]) throw new UserError(alreadyAttachedElsewhere(clash[1], clash[2]));
    throw err;
  }
  return { attached: true, site, domain, status: "Live", extra_hostnames: extras } satisfies AttachResult;
}

async function runAttach(job: JobHandle<AttachInput>): Promise<AttachResult> {
  return job.step("attach", () => attachDomainUnderLock(job.input));
}

registerJobKind(JOB_KIND, runAttach);

const attachDomain = defineTool({
  name: "attach_domain",
  description:
    "Attach a Cloudflare zone to a site that publish_live has made Ready, and make the site Live on it. It asks for confirmation first: call without confirm_token to preview, then again with the token; the attach runs as a job to follow with get_job.",
  minRole: "editor",
  perMinute: 10,
  destructive: true,
  input: {
    site: z.string().min(1).max(200).describe(SITE_HELP),
    domain: z.string().min(1).max(253).describe(DOMAIN_HELP),
    confirm_token: z.string().min(1).max(200).optional(),
  },
  run: async ({ site, domain: rawDomain, confirm_token }, ctx: McpCtx) => {
    const domain = normalizeDomainInput(rawDomain);
    const entry = await checkAttachable(site, domain, ctx.email);
    const zoneId = await zoneIdFor(domain);
    // The confirm hash covers exactly this object, both times.
    const key = { site: entry.domain, domain };

    if (confirm_token === undefined) {
      return {
        dry_run: true,
        will: `Attach ${domain} to ${entry.domain}, register it on the worker, copy staging KV to production and turn on email routing. The site's status becomes Live.`,
        confirm_token: await createConfirm(ctx.email, JOB_KIND, key),
      };
    }

    if (!(await useConfirm(confirm_token, ctx.email, JOB_KIND, key))) throw new UserError(CONFIRM_FAILED);
    // Many Cloudflare, KV and Git calls: longer than one request may take, so run it as a job.
    const input: AttachInput = { site: entry.domain, domain, zone_id: zoneId };
    const { job_id } = await startJob(JOB_KIND, input, ctx, runAttach);
    return { job_id, note: "The attach is running. Poll get_job with this job_id until it is done." };
  },
});

export const DOMAIN_ATTACH_TOOLS: readonly ToolRegistrar[] = [listAvailableZones, attachDomain];
