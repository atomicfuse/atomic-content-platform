import { z } from "zod";
import { vetDomain, type MajesticInput, type VetResult } from "@/lib/domain-vetting/vet";
import { formatSlackText } from "@/lib/domain-vetting/slack";
import { sleep } from "@/lib/domain-vetting/http";
import { defineTool, UserError, type ToolRegistrar } from "../define-tool";
import { registerJobKind, startJob, type JobHandle } from "../jobs";

/**
 * `vet_domains`: the domain-vetting skill's check script, run server-side as a
 * background job (the Wayback Machine needs pauses, so it takes about 3 minutes
 * a domain, longer while another job uses the shared Wayback pacer). One job step per domain; a step only reads public data, so it is
 * safe to re-run on resume.
 */

export const VET_JOB_KIND = "vet_domains";
/** Pause between domains (as the script does), so Google and the Wayback Machine aren't hit in bursts. */
export const DOMAIN_GAP_MS = 6_000;
const MAX_DOMAINS = 20;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const domainField = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HOSTNAME, "Each domain must be a plain hostname like example.com (no https:// or path)");

/** Drop a leading "www." (as the script does): the registrable name is what gets vetted. */
function bare(domain: string): string {
  return domain.startsWith("www.") ? domain.slice(4) : domain;
}

interface VetJobInput {
  domains: string[];
  majestic: MajesticInput[];
}

export interface VetJobResult {
  results: VetResult[];
  /** Plain text for Slack: BUY / BUY, with a note / AVOID, one line per domain. */
  slack_text: string;
}

async function runVetJob(job: JobHandle<VetJobInput>): Promise<VetJobResult> {
  const { domains } = job.input;
  const majestic = new Map(job.input.majestic.map((m) => [m.domain, m]));
  const results: VetResult[] = [];
  for (const [i, domain] of domains.entries()) {
    const result = await job.step(`vet ${domain}`, async (s) => {
      if (i > 0) await sleep(DOMAIN_GAP_MS);
      job.log(`Checking ${domain} (${i + 1} of ${domains.length})`);
      const r = await vetDomain(domain, majestic.get(domain));
      s.note(r.verdict);
      return r;
    });
    results.push(result);
  }
  return { results, slack_text: formatSlackText(results) };
}

registerJobKind(VET_JOB_KIND, runVetJob);

const vetDomains = defineTool({
  name: "vet_domains",
  description:
    "Vet up to 20 domains before buying (registration, browser safety status, blacklists, full archive history and yearly homepage titles) and give each a BUY / BUY, with a note / AVOID verdict. Runs as a job of about 3 minutes a domain: poll get_job for the verdicts and a Slack-ready text.",
  minRole: "editor",
  perMinute: 5,
  input: {
    domains: z.array(domainField).min(1).max(MAX_DOMAINS).describe("Domains to vet, e.g. example.com"),
    majestic: z
      .array(
        z.object({
          domain: domainField,
          tf: z.number().int().min(0).max(100).optional().describe("Majestic Trust Flow (Historic index)"),
          last_title: z.string().max(300).optional().describe("The last homepage title Majestic's crawler saw"),
          anchors_flagged: z
            .array(z.string().max(300))
            .max(100)
            .optional()
            .describe("Spam link texts seen in Majestic (casino, pharma, knock-offs…)"),
        }),
      )
      .max(MAX_DOMAINS)
      .optional()
      .describe("What the browser step read in Majestic, per domain"),
  },
  async run({ domains, majestic }, ctx) {
    const list = [...new Set(domains.map(bare))];
    const byDomain = new Map<string, MajesticInput>();
    for (const m of majestic ?? []) {
      const domain = bare(m.domain);
      if (!list.includes(domain)) throw new UserError(`Majestic data for ${domain}, but it isn't in domains`);
      byDomain.set(domain, {
        domain,
        ...(m.tf !== undefined ? { tf: m.tf } : {}),
        ...(m.last_title !== undefined ? { last_title: m.last_title } : {}),
        ...(m.anchors_flagged !== undefined ? { anchors_flagged: m.anchors_flagged } : {}),
      });
    }
    const input: VetJobInput = { domains: list, majestic: [...byDomain.values()] };
    const { job_id } = await startJob(VET_JOB_KIND, input, ctx, runVetJob);
    const n = list.length;
    return {
      job_id,
      domains: list,
      note:
        `Checking ${n} ${n === 1 ? "domain" : "domains"} takes about ${3 * n} minutes ` +
        "(about 3 a domain; longer while another vetting job or backlinks run uses the Wayback Machine). " +
        "If get_job says interrupted, continue it with resume_job. Poll get_job with this job_id; when it's done, result.results has each domain's verdict and reasons, and result.slack_text is a starting point for the Slack post (hand-check any domain whose note says a check couldn't be read, and leave AVOIDs out unless asked).",
    };
  },
});

export const VETTING_TOOLS: readonly ToolRegistrar[] = [vetDomains];
