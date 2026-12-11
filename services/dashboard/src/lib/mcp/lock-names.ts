/**
 * The network-wide `site-create` lock: one change to the site list at a time
 * (createSiteCore and attachCustomDomainCore). Shared by create_site,
 * attach_domain and launch_site (through their create and attach steps).
 */
export const SITE_CREATE_LOCK = "site-create";
export const SITE_CREATE_LOCK_TTL_MS = 10 * 60_000;
/** A job has no gateway limit: wait as long as a holder may keep the lock, so queued changes run in turn. */
export const SITE_CREATE_LOCK_WAIT_MS = SITE_CREATE_LOCK_TTL_MS;

/** A job step that waited out the lock: the job fails with this, and is resumed later. */
export const LOCK_BUSY_IN_JOB = "Another site change is running right now. In a minute, resume this job with resume_job.";
