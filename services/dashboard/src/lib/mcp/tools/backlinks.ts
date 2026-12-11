import { z } from "zod";
import { getSiteConfig } from "@/lib/db/site-configs";
import {
  buildSiteRedirects,
  combineSiteResults,
  MAX_URLS_PER_SITE,
  type BacklinkJobResult,
  type SiteBacklinkResult,
} from "@/lib/backlinks/build";
import { MAX_URL_LENGTH, type OldUrl } from "@/lib/backlinks/filter";
import { defineTool, UserError, type ToolRegistrar } from "../define-tool";
import { registerJobKind, startJob, type JobHandle } from "../jobs";
import { findSite } from "../site-id";
import { loadArticles, topicsOf } from "./read";

export const BACKLINK_JOB_KIND = "build_backlink_redirects";
const MAX_SITES = 10;
/** Old URLs per call, over all its sites (keeps the stored job well under Mongo's 16 MB). */
export const MAX_URLS_PER_CALL = 2_000;

function totalUrls(sites: ReadonlyArray<{ old_urls?: readonly unknown[] | undefined }>): number {
  return sites.reduce((n, s) => n + (s.old_urls?.length ?? 0), 0);
}

function tooManyUrls(total: number): string {
  return `At most ${MAX_URLS_PER_CALL.toLocaleString("en-US")} old URLs per call (you gave ${total}); split the sites over more calls.`;
}

interface BacklinkJobInput {
  sites: Array<{ site: string; host: string; old_urls?: OldUrl[] }>;
}

/**
 * One step per site (read-only HTTP checks, so a resumed step can safely run
 * again). The person reviews the rows and uploads the CSV to Cloudflare Bulk
 * Redirects themselves; nothing here writes to Cloudflare.
 */
async function runBacklinkJob(job: JobHandle<BacklinkJobInput>): Promise<BacklinkJobResult> {
  const results: SiteBacklinkResult[] = [];
  for (const item of job.input.sites) {
    const result = await job.step(`site:${item.site}`, async (s) => {
      const entry = await findSite(item.site);
      const [config, articles] = await Promise.all([
        getSiteConfig(entry.domain, entry.staging_branch ?? undefined),
        loadArticles(entry, "live"),
      ]);
      const published = articles
        .filter((a) => a.status === "published")
        .map((a) => ({ slug: a.slug, title: a.title ?? a.slug, topics: a.topics ?? [] }));
      const built = await buildSiteRedirects(
        { host: item.host, articles: published, topics: topicsOf(config) },
        item.old_urls,
      );
      s.note(
        `${built.review.length} redirects, ${built.left_as_404.length} left as 404, ${built.left_alone.length} real pages left alone`,
      );
      return built;
    });
    results.push(result);
  }
  return combineSiteResults(results);
}

registerJobKind(BACKLINK_JOB_KIND, runBacklinkJob);

const buildBacklinkRedirects = defineTool({
  name: "build_backlink_redirects",
  description:
    "Turn a new site's old backlink URLs into checked 301 redirects and a Cloudflare Bulk Redirects CSV for a person to upload. Runs as a job: poll get_job for the review list and the CSV.",
  minRole: "editor",
  perMinute: 5,
  input: {
    sites: z
      .array(
        z.object({
          site: z.string().min(1).max(253).describe("Site slug or domain, e.g. sunsetfare or sunsetfare.com"),
          old_urls: z
            .array(
              z.object({
                url: z.string().min(1).max(MAX_URL_LENGTH),
                ref_domains: z.number().int().min(0),
              }),
            )
            .max(MAX_URLS_PER_SITE)
            .optional()
            .describe("Old URLs with their referring-domain counts (e.g. a Majestic Top Pages export). Leave out to use the Wayback Machine list instead (weaker)."),
        }),
      )
      .min(1)
      .max(MAX_SITES)
      .superRefine((sites, zctx) => {
        const total = totalUrls(sites);
        if (total > MAX_URLS_PER_CALL) zctx.addIssue({ code: z.ZodIssueCode.custom, message: tooManyUrls(total) });
      }),
  },
  async run({ sites }, ctx) {
    // The schema refuses this first; kept so the rule holds whatever validates the input.
    const total = totalUrls(sites);
    if (total > MAX_URLS_PER_CALL) throw new UserError(tooManyUrls(total));
    const seen = new Set<string>();
    const resolved: BacklinkJobInput["sites"] = [];
    for (const item of sites) {
      const entry = await findSite(item.site);
      if (seen.has(entry.domain)) throw new UserError(`${entry.domain} is listed more than once`);
      seen.add(entry.domain);
      if (!entry.custom_domain) {
        throw new UserError(`${entry.domain} has no custom domain yet; attach a domain first`);
      }
      resolved.push({
        site: entry.domain,
        // Exactly as stored: a `www.` custom domain keeps its `www.` in the CSV and the checks.
        host: entry.custom_domain.trim(),
        ...(item.old_urls ? { old_urls: item.old_urls } : {}),
      });
    }
    const { job_id } = await startJob(BACKLINK_JOB_KIND, { sites: resolved }, ctx, runBacklinkJob);
    return {
      job_id,
      note: "Checking the old and new URLs in the background. Poll get_job with this job_id; its result has the review list, what was left as 404, and the CSV for the person to upload to Cloudflare Bulk Redirects.",
    };
  },
});

export const BACKLINK_TOOLS: readonly ToolRegistrar[] = [buildBacklinkRedirects];
