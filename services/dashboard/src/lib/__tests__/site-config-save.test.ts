import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `saveSiteConfigCore` is the body of `POST /api/sites/save`; the route only
 * parses the request and maps the result to a response. Status codes and
 * bodies must stay exactly what they were.
 */

const authMock = vi.fn(async (): Promise<never> => {
  throw new Error("auth() must not be called by a core");
});
vi.mock("@/lib/auth", () => ({ auth: () => authMock() }));
vi.mock("@/lib/db/auth-gate-events", () => ({ isGatePaused: vi.fn(async () => false) }));

const github = vi.hoisted(() => ({ commitSiteFiles: vi.fn(async (..._args: unknown[]) => undefined) }));
const db = vi.hoisted(() => ({
  upsertSiteConfig: vi.fn(),
  config: {} as Record<string, unknown>,
  sites: [] as Array<Record<string, unknown>>,
}));

const nextCache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("next/cache", () => nextCache);
vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn(async () => ({ sites: db.sites })),
  updateDashboardIndexEntry: vi.fn(),
}));
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: vi.fn(async () => structuredClone(db.config)),
  upsertSiteConfig: db.upsertSiteConfig,
}));
vi.mock("@/lib/github", () => ({ ...github, updateSiteInIndex: vi.fn() }));
vi.mock("@/lib/cloudflare", () => ({ upsertDnsTxtRecord: vi.fn(), deleteDnsTxtRecord: vi.fn() }));
vi.mock("@/lib/favicon-extractor", () => ({ extractFaviconFromLogo: vi.fn(async (b: Buffer) => b) }));
vi.mock("@/lib/remove-background", () => ({ removeBackground: vi.fn(async (b: Buffer) => b) }));
vi.mock("@/lib/r2-upload", () => ({ uploadToR2: vi.fn(async () => true) }));
vi.mock("@/lib/grid-config", () => ({ applyGridConfigUpdates: vi.fn() }));
vi.mock("@/lib/authors/store", () => ({
  listAuthors: vi.fn(async () => []),
  readAuthor: vi.fn(async () => null),
  updateAuthor: vi.fn(),
}));

import { saveSiteConfigCore } from "../site-config-save";
import { POST } from "@/app/api/sites/save/route";

const req = (body: unknown): Parameters<typeof POST>[0] =>
  ({ json: async () => body }) as unknown as Parameters<typeof POST>[0];

const savedEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTH_GATE_MODE = "enforce";
  db.config = { site_name: "Trail Notes", brief: { topics: ["Hiking"] } };
  db.sites = [{ domain: "trailnotes", staging_branch: "staging/trailnotes" }];
});
afterEach(() => {
  process.env = { ...savedEnv };
});

describe("saveSiteConfigCore", () => {
  it("ok: commits site.yaml to staging and never reads the session", async () => {
    const result = await saveSiteConfigCore({
      domain: "trailnotes",
      configUpdates: { siteName: "Trail Notes Daily" },
      logoBase64: null,
      faviconBase64: null,
    });
    expect(result).toEqual({ status: "ok" });
    expect(github.commitSiteFiles).toHaveBeenCalledWith(
      "trailnotes",
      [expect.objectContaining({ path: "sites/trailnotes/site.yaml", content: expect.stringContaining("site_name: Trail Notes Daily") })],
      "update site config",
      "staging/trailnotes",
    );
    expect(db.upsertSiteConfig).toHaveBeenCalledWith("trailnotes", expect.objectContaining({ site_name: "Trail Notes Daily" }));
    expect(authMock).not.toHaveBeenCalled();
  });

  it("missing site → 400 error result", async () => {
    const result = await saveSiteConfigCore({ domain: "nosuchsite", configUpdates: null, logoBase64: null, faviconBase64: null });
    expect(result).toEqual({ status: "error", httpStatus: 400, message: "No staging branch for this site" });
    expect(github.commitSiteFiles).not.toHaveBeenCalled();
  });

  it("authors already set with onlyIfNoAuthors → 409 error result with its code", async () => {
    db.config = { ...db.config, authors: [{ id: "maya-ortiz", topics: ["Hiking"] }] };
    const result = await saveSiteConfigCore({
      domain: "trailnotes",
      configUpdates: { authors: [{ id: "maya-ortiz", topics: [] }], onlyIfNoAuthors: true },
      logoBase64: null,
      faviconBase64: null,
    });
    expect(result).toEqual({ status: "error", httpStatus: 409, message: "This site already has authors", code: "has-authors" });
  });

  it("a throwing revalidatePath (detached MCP job) does not turn a committed save into a 500", async () => {
    nextCache.revalidatePath.mockImplementationOnce(() => {
      throw new Error("static generation store missing");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await saveSiteConfigCore({ domain: "trailnotes", configUpdates: { siteName: "X" }, logoBase64: null, faviconBase64: null });
    expect(result).toEqual({ status: "ok" });
    warn.mockRestore();
  });

  it("an unexpected error → 500 error result", async () => {
    github.commitSiteFiles.mockRejectedValueOnce(new Error("GitHub is down"));
    const result = await saveSiteConfigCore({ domain: "trailnotes", configUpdates: { siteName: "X" }, logoBase64: null, faviconBase64: null });
    expect(result).toEqual({ status: "error", httpStatus: 500, message: "GitHub is down" });
  });
});

describe("POST /api/sites/save keeps its status codes and bodies", () => {
  it("ok → 200 { status: ok }", async () => {
    const res = await POST(req({ domain: "trailnotes", configUpdates: { siteName: "New" }, logoBase64: null, faviconBase64: null }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("missing site → 400 with the same body", async () => {
    const res = await POST(req({ domain: "nosuchsite", configUpdates: null, logoBase64: null, faviconBase64: null }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ status: "error", message: "No staging branch for this site" });
  });

  it("missing domain → 400", async () => {
    const res = await POST(req({ configUpdates: null, logoBase64: null, faviconBase64: null }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ status: "error", message: "domain is required" });
  });

  it("invalid JSON → 400", async () => {
    const bad = { json: async () => { throw new SyntaxError("bad"); } } as unknown as Parameters<typeof POST>[0];
    const res = await POST(bad);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ status: "error", message: "Invalid JSON body" });
  });

  it("409 has-authors → same status and body", async () => {
    db.config = { ...db.config, authors: [{ id: "maya-ortiz", topics: ["Hiking"] }] };
    const res = await POST(req({ domain: "trailnotes", logoBase64: null, faviconBase64: null, configUpdates: { authors: [{ id: "maya-ortiz", topics: [] }], onlyIfNoAuthors: true } }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ status: "error", message: "This site already has authors", code: "has-authors" });
  });

  it("unexpected error → 500 with the message", async () => {
    github.commitSiteFiles.mockRejectedValueOnce(new Error("GitHub is down"));
    const res = await POST(req({ domain: "trailnotes", configUpdates: { siteName: "X" }, logoBase64: null, faviconBase64: null }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ status: "error", message: "GitHub is down" });
  });
});
