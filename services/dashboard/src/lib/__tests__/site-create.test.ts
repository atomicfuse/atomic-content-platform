import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WizardFormData } from "@/types/dashboard";

/**
 * `createSiteCore` is the session-free body of the `createSiteAndBuildStaging`
 * action (MCP tools call it with no browser session). The core never reads the
 * session; the action still checks the role first and then delegates.
 */

const authMock = vi.fn(async (): Promise<never> => {
  throw new Error("auth() must not be called by a core");
});
vi.mock("@/lib/auth", () => ({ auth: () => authMock() }));
vi.mock("@/lib/db/auth-gate-events", () => ({ isGatePaused: vi.fn(async () => false) }));
vi.mock("@/lib/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/access")>();
  return { ...actual, requireRole: vi.fn(actual.requireRole) };
});

vi.mock("@/lib/db/dashboard-index", () => ({
  getDashboardIndex: vi.fn().mockResolvedValue({ sites: [] }),
  upsertDashboardIndexEntry: vi.fn().mockResolvedValue(undefined),
  updateDashboardIndexEntry: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/db/site-configs", () => ({
  getSiteConfig: vi.fn(),
  upsertSiteConfig: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/github", () => ({
  commitSiteFiles: vi.fn().mockResolvedValue(undefined),
  writeDashboardIndex: vi.fn().mockResolvedValue(undefined),
  updateSiteInIndex: vi.fn().mockResolvedValue(undefined),
  addSitesToIndex: vi.fn().mockResolvedValue(undefined),
  createBranch: vi.fn().mockResolvedValue(undefined),
  branchExists: vi.fn().mockResolvedValue(false),
  triggerWorkflowViaPush: vi.fn().mockResolvedValue(undefined),
  readFileBase64: vi.fn(),
  readFileContent: vi.fn(),
  commitNetworkFiles: vi.fn().mockResolvedValue(undefined),
  copySiteTreeToMain: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/cloudflare", () => ({
  listZones: vi.fn(),
  registerWorkerCustomDomain: vi.fn(),
  deregisterWorkerCustomDomain: vi.fn(),
  deleteConflictingDnsRecords: vi.fn(),
  putKVEntry: vi.fn(),
  deleteKVEntry: vi.fn(),
  getKVEntry: vi.fn(),
  listKVKeys: vi.fn(),
  bulkPutKV: vi.fn(),
}));
vi.mock("@/lib/constants", () => ({
  workerPreviewUrl: vi.fn((f: string) => `https://staging.workers.dev/?_atl_site=${f}`),
  getKvNamespaces: () => ({ prod: "prod-ns", staging: "staging-ns" }),
}));
vi.mock("@/lib/general-image", () => ({
  generateAndUploadDefaultSiteImage: vi.fn().mockResolvedValue({ success: true }),
}));
vi.mock("@/lib/r2-upload", () => ({ uploadToR2: vi.fn().mockResolvedValue(true) }));
vi.mock("@/lib/remove-background", () => ({ removeBackground: vi.fn() }));
vi.mock("@/lib/favicon-extractor", () => ({ extractFaviconFromLogo: vi.fn() }));
vi.mock("@/lib/email-routing", () => ({ enableEmailRouting: vi.fn(), createEmailRoutingRule: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { createSiteCore } from "../site-create";
import { DEFAULT_WIZARD_FORM, defaultWizardForm } from "../wizard-defaults";
import { createSiteAndBuildStaging } from "@/actions/wizard";
import { requireRole } from "@/lib/access";
import { addSitesToIndex, commitSiteFiles } from "@/lib/github";

function form(overrides: Partial<WizardFormData> = {}): WizardFormData {
  return {
    ...defaultWizardForm(),
    pagesProjectName: "trailnotes",
    siteName: "Trail Notes",
    topics: ["Hiking"],
    ...overrides,
  };
}

const savedEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  // Enforce mode: a core that called requireRole would reach auth().
  process.env.AUTH_GATE_MODE = "enforce";
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
});
afterEach(() => {
  process.env = { ...savedEnv };
});

describe("createSiteCore", () => {
  it("creates the staging site without reading the session", async () => {
    const result = await createSiteCore(form());

    expect(result).toEqual({
      stagingUrl: "https://staging.workers.dev/?_atl_site=trailnotes",
      siteFolder: "trailnotes",
    });
    expect(commitSiteFiles).toHaveBeenCalledWith(
      "trailnotes",
      expect.any(Array),
      "create site",
      "staging/trailnotes",
    );
    expect(addSitesToIndex).toHaveBeenCalledWith([
      expect.objectContaining({ domain: "trailnotes", status: "Staging" }),
    ]);
    expect(requireRole).not.toHaveBeenCalled();
    expect(authMock).not.toHaveBeenCalled();
  });

  it("refuses a reserved slug", async () => {
    await expect(createSiteCore(form({ pagesProjectName: "authors" }))).rejects.toThrow(/reserved/);
    expect(commitSiteFiles).not.toHaveBeenCalled();
  });
});

describe("createSiteAndBuildStaging (action)", () => {
  it("checks the editor role and then delegates to the core", async () => {
    authMock.mockResolvedValueOnce(null as never);
    await expect(createSiteAndBuildStaging(form())).rejects.toThrow("Not signed in");
    expect(requireRole).toHaveBeenCalledWith("editor");
    expect(commitSiteFiles).not.toHaveBeenCalled();
  });

  it("in log mode returns exactly what the core returns", async () => {
    delete process.env.AUTH_GATE_MODE;
    const result = await createSiteAndBuildStaging(form());
    expect(requireRole).toHaveBeenCalledWith("editor");
    expect(result).toEqual({
      stagingUrl: "https://staging.workers.dev/?_atl_site=trailnotes",
      siteFolder: "trailnotes",
    });
    expect(vi.mocked(requireRole).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(commitSiteFiles).mock.invocationCallOrder[0]!,
    );
  });
});

describe("DEFAULT_WIZARD_FORM", () => {
  it("is the wizard's blank form", () => {
    expect(DEFAULT_WIZARD_FORM.pagesProjectName).toBe("");
    expect(DEFAULT_WIZARD_FORM.template).toBe("modern");
    expect(DEFAULT_WIZARD_FORM.articlesPerDay).toBe(1);
    expect(DEFAULT_WIZARD_FORM.preferredDays).toEqual(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]);
  });

  it("is deep-frozen; defaultWizardForm() hands out independent mutable copies", () => {
    expect(Object.isFrozen(DEFAULT_WIZARD_FORM)).toBe(true);
    expect(Object.isFrozen(DEFAULT_WIZARD_FORM.themeColors)).toBe(true);
    expect(Object.isFrozen(DEFAULT_WIZARD_FORM.themeLayout.hero)).toBe(true);

    const a = defaultWizardForm();
    const b = defaultWizardForm();
    expect(a).toEqual(DEFAULT_WIZARD_FORM);
    a.themeColors.primary = "#ff0000";
    a.preferredDays.push("Saturday");
    a.themeLayout.hero.count = 3;
    expect(b.themeColors.primary).toBe("#1a1a2e");
    expect(b.preferredDays).toHaveLength(5);
    expect(DEFAULT_WIZARD_FORM.themeColors.primary).toBe("#1a1a2e");
    expect(DEFAULT_WIZARD_FORM.themeLayout.hero.count).toBe(4);
  });
});
