/* Fixture HTTP and DNS answers for the domain-vetting tests. No network, no DNS. */
import { vi, type Mock } from "vitest";

export interface DomainFixture {
  /** RDAP HTTP status (404 = free). */
  rdap: number;
  /** Safe Browsing status code, or a raw body (e.g. a captcha page). */
  sb: number | string;
  /** Archived URLs (CDX `fl=original`), or null when the CDX keeps failing. */
  urls: string[] | null;
  /** One homepage snapshot per year: CDX timestamp + raw HTML (+ HTTP status, default 200). */
  snapshots: Array<{ ts: string; html: string; status?: number }>;
  /** The yearly snapshot (timestamp) CDX query keeps failing. */
  timestampsDown?: boolean;
  /** DNSBL answers by zone; missing = NXDOMAIN (not listed). */
  dns?: { spamhaus?: string; surbl?: string };
}

export function sbBody(domain: string, code: number): string {
  return `)]}'\n[["sb.ssr",${code},false,false,false,false,false,1733900000000,"${domain}"]]`;
}

function page(title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>hi</body></html>`;
}

const DRUGS = [
  "synthroid", "cialis", "viagra", "levitra", "propecia", "zoloft", "prozac", "xanax", "valium", "ambien",
  "lasix", "nexium", "lipitor", "zithromax", "amoxil", "doxycycline", "prednisone", "clomid", "accutane", "diflucan",
];

/** The December 2026 cases from the skill's red-flags reference. */
export const DECEMBER: Record<string, DomainFixture> = {
  // Filipino blog, then Chinese gambling (万博) in 2018 and 2022.
  "tanggera.com": {
    rdap: 404,
    sb: 6,
    urls: ["http://tanggera.com/", "http://tanggera.com/2015/03/pinoy-food-trip/", "http://tanggera.com/about/"],
    snapshots: [
      { ts: "20140612000000", html: page("Tanggera | A Filipino Blog") },
      { ts: "20180305000000", html: page("万博体育官方网站 - ManBetX") },
      { ts: "20220711000000", html: page("万博(中国)官方网站") },
    ],
  },
  // Real UK garden site, then ~60 hacked pharmacy pages in 2022; titles stayed clean.
  "germinategardens.com": {
    rdap: 404,
    sb: 1,
    urls: [
      "http://germinategardens.com/",
      "http://germinategardens.com/services/garden-design/",
      ...DRUGS.flatMap((d) => [
        `http://germinategardens.com/buy-${d}-without-prescription/`,
        `http://germinategardens.com/${d}-canadian-pharmacy/`,
        `http://germinategardens.com/buy-generic-${d}/`,
      ]),
    ],
    snapshots: [
      { ts: "20160101000000", html: page("Germinate Gardens | Garden design in Kent") },
      { ts: "20220101000000", html: page("Germinate Gardens | Garden design in Kent") },
    ],
  },
  // Looked clean (TF 28), but Safe Browsing status 3 ("some pages unsafe").
  "philadelphiacityguide.com": {
    rdap: 404,
    sb: 3,
    urls: ["http://philadelphiacityguide.com/", "http://philadelphiacityguide.com/things-to-do/", "http://philadelphiacityguide.com/restaurants/"],
    snapshots: [{ ts: "20120101000000", html: page("Philadelphia City Guide") }],
  },
  // Clean all the way. A parking lander's long base64 token must not cause a false hit.
  "totemcontent.com": {
    rdap: 404,
    sb: 6,
    urls: [
      "http://totemcontent.com/",
      "http://totemcontent.com/about/",
      "http://totemcontent.com/blog/content-strategy-tips/",
      "http://totemcontent.com/wp-content/themes/totem/style.css",
      "http://totemcontent.com/?lgky=cG9ybi1jYXNpbm8tc2xvdHMtcG9rZXItYmV0dGluZy14eHgtcG9ybg",
    ],
    snapshots: [
      { ts: "20150101000000", html: page("Totem Content | Content marketing studio") },
      { ts: "20190101000000", html: page("Totem Content &amp; Co | Content marketing studio") },
    ],
  },
  // French cake designer (a small closed business). One harmless keyword hit to look at.
  "justladycake.com": {
    rdap: 404,
    sb: 6,
    urls: [
      "http://justladycake.com/",
      "http://justladycake.com/gateaux/",
      "http://justladycake.com/gateaux/gateau-poker-anniversaire/",
    ],
    snapshots: [{ ts: "20170101000000", html: page("Just Lady Cake - Cake designer") }],
  },
};

function domainOf(url: string): string | undefined {
  const rdap = url.match(/rdap\.verisign\.com\/(?:com|net)\/v1\/domain\/([^/?]+)$/);
  if (rdap) return rdap[1];
  const sb = url.match(/safebrowsing\/status\?site=([^&]+)$/);
  if (sb) return decodeURIComponent(sb[1]!);
  const cdx = url.match(/cdx\/search\/cdx\?url=([^/&]+)\//);
  if (cdx) return cdx[1];
  const snap = url.match(/web\.archive\.org\/web\/\d+id_\/http:\/\/([^/]+)\//);
  if (snap) return snap[1];
  return undefined;
}

/** A `fetch` stand-in answering from the fixtures. Unknown URLs get a 404. */
export function fixtureFetch(fixtures: Record<string, DomainFixture>): Mock<(input: string | URL, init?: RequestInit) => Promise<Response>> {
  return vi.fn(async (input: string | URL): Promise<Response> => {
    const url = String(input);
    const domain = domainOf(url);
    const fx = domain ? fixtures[domain] : undefined;
    if (!domain || !fx) return new Response("not found", { status: 404 });

    if (url.includes("rdap.verisign.com")) return new Response(fx.rdap === 200 ? "{}" : "", { status: fx.rdap });
    if (url.includes("transparencyreport.google.com")) {
      return new Response(typeof fx.sb === "number" ? sbBody(domain, fx.sb) : fx.sb, { status: 200 });
    }
    if (url.includes("/cdx/search/cdx")) {
      if (url.includes("fl=original")) {
        if (fx.urls === null) return new Response("<html>Service Unavailable</html>", { status: 503 });
        return new Response(fx.urls.join("\n") + "\n", { status: 200 });
      }
      if (fx.timestampsDown) return new Response("<html>Service Unavailable</html>", { status: 503 });
      return new Response(fx.snapshots.map((s) => s.ts).join("\n") + "\n", { status: 200 });
    }
    const ts = url.match(/\/web\/(\d+)id_\//)?.[1];
    const snap = fx.snapshots.find((s) => s.ts === ts);
    return snap ? new Response(snap.html, { status: snap.status ?? 200 }) : new Response("", { status: 404 });
  });
}

export function nxdomain(host: string): Error {
  return Object.assign(new Error(`queryA ENOTFOUND ${host}`), { code: "ENOTFOUND" });
}

/** A `resolve4` stand-in answering from the fixtures' `dns` entries. */
export function fixtureDns(fixtures: Record<string, DomainFixture>): (host: string) => Promise<string[]> {
  return async (host: string): Promise<string[]> => {
    for (const [domain, fx] of Object.entries(fixtures)) {
      if (host === `${domain}.dbl.spamhaus.org` && fx.dns?.spamhaus) return [fx.dns.spamhaus];
      if (host === `${domain}.multi.surbl.org` && fx.dns?.surbl) return [fx.dns.surbl];
    }
    throw nxdomain(host);
  };
}
