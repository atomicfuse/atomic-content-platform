import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import SettingsAccessPage from "../page";
import { ToastProvider } from "@/components/ui/Toast";

const fetchMock = vi.fn();

function res(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Settings → Access page", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("a 401 asks the visitor to sign in, with a link back here", async () => {
    fetchMock.mockImplementation(async () => res(401, { error: "Sign in required" }));
    render(<SettingsAccessPage />);
    expect(await screen.findByText("Please sign in to see this page.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/auth/signin?callbackUrl=%2Fsettings%2Faccess",
    );
  });

  it("a 403 still says only admins can manage access", async () => {
    fetchMock.mockImplementation(async () => res(403, { error: "Admin access required" }));
    render(<SettingsAccessPage />);
    expect(await screen.findByText("Only admins can manage access.")).toBeInTheDocument();
  });

  it("shows why a sign-in was refused", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/mcp-tokens")
        ? res(200, { tokens: [] })
        : url.includes("/mcp-activity")
          ? res(200, { rows: [] })
          : url.endsWith("/gate")
        ? res(200, {
            mode: "log",
            paused: false,
            events: [
              {
                who: "friend@gmail.com",
                signedIn: false,
                approved: true,
                count: 1,
                lastSeen: "2026-12-10T10:00:00.000Z",
                paths: [
                  {
                    method: "GET",
                    path: "/auth/signin",
                    kind: "denied_signin",
                    count: 1,
                    lastSeen: "2026-12-10T10:00:00.000Z",
                    reason: "email-unverified",
                  },
                ],
              },
            ],
          })
        : res(200, { users: [], bootstrapAdmins: [] }),
    );
    render(<SettingsAccessPage />);
    expect(await screen.findByText("Google email not verified")).toBeInTheDocument();
  });

  it("marks a viewer's refused write as view-only in the report", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/mcp-tokens")
        ? res(200, { tokens: [] })
        : url.includes("/mcp-activity")
          ? res(200, { rows: [] })
          : url.endsWith("/gate")
        ? res(200, {
            mode: "log",
            paused: false,
            events: [
              {
                who: "friend@gmail.com",
                signedIn: true,
                approved: true,
                count: 2,
                lastSeen: "2026-12-10T10:00:00.000Z",
                paths: [
                  {
                    method: "POST",
                    path: "/api/sites/save",
                    kind: "would-block",
                    count: 2,
                    lastSeen: "2026-12-10T10:00:00.000Z",
                    reason: "viewer-write",
                  },
                ],
              },
            ],
          })
        : res(200, { users: [], bootstrapAdmins: [] }),
    );
    render(<SettingsAccessPage />);
    expect(await screen.findByText("view-only")).toBeInTheDocument();
  });

  describe("offboarding", () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    function adminPage(): void {
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
        if (url.startsWith("/api/settings/mcp-tokens/all")) return res(200, { ok: true, revoked: 2 });
        if (url.includes("/mcp-tokens")) {
          return res(200, {
            tokens: [
              {
                id: "t1",
                label: "laptop",
                created_at: "2026-12-01T10:00:00.000Z",
                last_used_at: null,
                expires_at: "2027-03-01T10:00:00.000Z",
              },
            ],
          });
        }
        if (url.includes("/mcp-activity")) return res(200, { rows: [] });
        if (url.endsWith("/gate")) return res(200, { mode: "log", paused: false, events: [] });
        if (init?.method === "POST") return res(200, { ok: true });
        return res(200, {
          users: [
            { email: "friend@gmail.com", role: "viewer", added_by: "boss@example.com", added_at: "2026-12-01T10:00:00.000Z" },
            { email: "staff@atomiclabs.io", role: "blocked", added_by: "boss@example.com", added_at: "2026-12-01T10:00:00.000Z" },
          ],
          bootstrapAdmins: [],
        });
      });
    }

    beforeEach(() => {
      calls.length = 0;
      adminPage();
    });

    it("the role select offers Blocked (no access); adding a block asks first", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      render(<SettingsAccessPage />);
      const select = (await screen.findByLabelText("Role")) as HTMLSelectElement;
      expect(screen.getByRole("option", { name: "Blocked (no access)" })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "lead@atomiclabs.io" } });
      fireEvent.change(select, { target: { value: "blocked" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(confirm).toHaveBeenCalledWith(
        "Block lead@atomiclabs.io? This person loses all access, including Claude/MCP, within a minute.",
      );
      expect(calls.some((c) => c.method === "POST")).toBe(false);

      confirm.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
      const post = calls.find((c) => c.method === "POST")!;
      expect(JSON.parse(post.body!)).toEqual({ email: "lead@atomiclabs.io", role: "blocked" });
      confirm.mockRestore();
    });

    it("shows a blocked row as blocked, with Unblock", async () => {
      render(<SettingsAccessPage />);
      expect(await screen.findByText("blocked (no access)")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Unblock" })).toBeInTheDocument();
    });

    it("each row's Revoke all MCP tokens asks, then calls the admin endpoint", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      render(<SettingsAccessPage />);
      const buttons = await screen.findAllByRole("button", { name: "Revoke all MCP tokens" });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[0]!);
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Revoke all MCP tokens for friend@gmail.com?"));
      await waitFor(() =>
        expect(calls).toContainEqual(
          expect.objectContaining({ url: "/api/settings/mcp-tokens/all?email=friend%40gmail.com", method: "DELETE" }),
        ),
      );
      confirm.mockRestore();
    });

    it("the email field revokes tokens for someone without a row; cancel sends nothing", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      render(<SettingsAccessPage />);
      fireEvent.change(await screen.findByLabelText("Person's email"), { target: { value: "lead@atomiclabs.io" } });
      fireEvent.click(screen.getByRole("button", { name: "Revoke MCP tokens" }));
      expect(calls.some((c) => c.url.startsWith("/api/settings/mcp-tokens/all"))).toBe(false);
      confirm.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: "Revoke MCP tokens" }));
      await waitFor(() =>
        expect(calls).toContainEqual(
          expect.objectContaining({ url: "/api/settings/mcp-tokens/all?email=lead%40atomiclabs.io", method: "DELETE" }),
        ),
      );
      confirm.mockRestore();
    });

    it("the tokens table shows each token's expiry date", async () => {
      render(<SettingsAccessPage />);
      expect(await screen.findByText("Expires")).toBeInTheDocument();
      // The tokens load after the table renders.
      expect(await screen.findByText(new Date("2027-03-01T10:00:00.000Z").toLocaleDateString())).toBeInTheDocument();
    });
  });

  describe("failed loads never look empty", () => {
    const PANEL =
      "Couldn't load access settings (the database didn't answer). Nobody has been locked out; the login lock lets people in when it can't check.";

    it("a 500 from both shows the error panel, not empty tables; Pause and Add are disabled", async () => {
      fetchMock.mockImplementation(async (url: string) =>
        url.includes("/mcp-tokens") ? res(200, { tokens: [] })
          : url.includes("/mcp-activity") ? res(200, { rows: [] })
            : res(500, { error: "Something went wrong" }),
      );
      render(<SettingsAccessPage />);
      expect(await screen.findByText(PANEL)).toBeInTheDocument();
      expect(screen.queryByText(/Mode:/)).not.toBeInTheDocument();
      expect(screen.queryByText("Nobody. Nothing would have been blocked.")).not.toBeInTheDocument();
      expect(screen.queryByText("Nobody has signed in yet.")).not.toBeInTheDocument();
      expect(screen.queryByText("No one added yet.")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pause login lock" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
      expect(screen.getByLabelText("Email")).toBeDisabled();
    });

    it("a gate failure with a good list still shows the panel, naming the env admins; Retry reloads", async () => {
      let gateUp = false;
      fetchMock.mockImplementation(async (url: string) =>
        url.includes("/mcp-tokens") ? res(200, { tokens: [] })
          : url.includes("/mcp-activity") ? res(200, { rows: [] })
            : url.endsWith("/gate")
              ? gateUp ? res(200, { mode: "log", paused: false, events: [] }) : res(500, {})
              : res(200, { users: [], bootstrapAdmins: ["boss@example.com"] }),
      );
      render(<SettingsAccessPage />);
      expect(await screen.findByText(PANEL)).toBeInTheDocument();
      expect(screen.getByText("Admins from the server settings: boss@example.com")).toBeInTheDocument();
      gateUp = true;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByText(/Mode:/)).toBeInTheDocument();
      expect(screen.queryByText(PANEL)).not.toBeInTheDocument();
    });

    it("a network error shows the panel too", async () => {
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/mcp-")) return res(200, { tokens: [], rows: [] });
        throw new TypeError("Failed to fetch");
      });
      render(<SettingsAccessPage />);
      expect(await screen.findByText(PANEL)).toBeInTheDocument();
    });

    it("listError shows the env admins plus a warning, and turns Add off", async () => {
      fetchMock.mockImplementation(async (url: string) =>
        url.includes("/mcp-tokens") ? res(200, { tokens: [] })
          : url.includes("/mcp-activity") ? res(200, { rows: [] })
            : url.endsWith("/gate") ? res(200, { mode: "enforce", paused: false, events: [] })
              : res(200, { users: [], bootstrapAdmins: ["boss@example.com"], listError: true }),
      );
      render(<SettingsAccessPage />);
      expect(await screen.findByText("boss@example.com")).toBeInTheDocument();
      expect(screen.getByText(/Couldn't read the approved-people list/)).toBeInTheDocument();
      expect(screen.queryByText("No one added yet.")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Pause login lock" })).not.toBeDisabled();
    });

    it("the MCP tokens and activity sections show Couldn't load with Retry, not an empty list", async () => {
      let up = false;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.includes("/mcp-tokens")) return up ? res(200, { tokens: [] }) : res(500, {});
        if (url.includes("/mcp-activity")) return up ? res(200, { rows: [] }) : res(500, {});
        if (url.endsWith("/gate")) return res(200, { mode: "log", paused: false, events: [] });
        return res(200, { users: [], bootstrapAdmins: [] });
      });
      render(<SettingsAccessPage />);
      await waitFor(() => expect(screen.getAllByText("Couldn't load.")).toHaveLength(2));
      expect(screen.queryByText("You have no tokens yet.")).not.toBeInTheDocument();
      expect(screen.queryByText("No activity yet.")).not.toBeInTheDocument();
      up = true;
      for (const b of screen.getAllByRole("button", { name: "Retry" })) fireEvent.click(b);
      expect(await screen.findByText("You have no tokens yet.")).toBeInTheDocument();
      expect(await screen.findByText("No activity yet.")).toBeInTheDocument();
      expect(screen.queryByText("Couldn't load.")).not.toBeInTheDocument();
    });

    it("the 403 view's token section also says Couldn't load on failure", async () => {
      fetchMock.mockImplementation(async (url: string) =>
        url.includes("/mcp-tokens") ? res(500, {}) : res(403, { error: "Admin access required" }),
      );
      render(<SettingsAccessPage />);
      expect(await screen.findByText("Only admins can manage access.")).toBeInTheDocument();
      expect(await screen.findByText("Couldn't load.")).toBeInTheDocument();
    });
  });

  describe("the pause switch", () => {
    const UNKNOWN = "Pause: unknown (couldn't check the database)";
    const SAVE_FAILED =
      "Couldn't save. The database didn't answer, so the lock is unchanged. Try again.";
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    function page(paused: boolean | null, post: () => Response = () => res(200, { ok: true })): void {
      calls.length = 0;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push({ url, method, body: init?.body as string | undefined });
        if (url.includes("/mcp-tokens")) return res(200, { tokens: [] });
        if (url.includes("/mcp-activity")) return res(200, { rows: [] });
        if (url.endsWith("/gate")) {
          return method === "POST" ? post() : res(200, { mode: "enforce", paused, events: [] });
        }
        return res(200, { users: [], bootstrapAdmins: [] });
      });
    }

    function gateGets(): number {
      return calls.filter((c) => c.url.endsWith("/gate") && c.method === "GET").length;
    }

    it("an unknown pause state says so and offers both Pause and Resume", async () => {
      page(null);
      render(<SettingsAccessPage />);
      expect(await screen.findByText(UNKNOWN)).toBeInTheDocument();
      expect(screen.queryByText(/^Paused:/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pause login lock" })).not.toBeDisabled();
      expect(screen.getByRole("button", { name: "Resume login lock" })).not.toBeDisabled();
    });

    it("Resume from the unknown state sends paused: false", async () => {
      page(null);
      render(<SettingsAccessPage />);
      fireEvent.click(await screen.findByRole("button", { name: "Resume login lock" }));
      fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
      await waitFor(() =>
        expect(calls.some((c) => c.method === "POST")).toBe(true),
      );
      const post = calls.find((c) => c.method === "POST")!;
      expect(JSON.parse(post.body!)).toEqual({ paused: false });
    });

    it("a known state shows just the one matching button", async () => {
      page(true);
      render(<SettingsAccessPage />);
      expect(await screen.findByText(/^Paused:/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Resume login lock" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Pause login lock" })).not.toBeInTheDocument();
      expect(screen.queryByText(UNKNOWN)).not.toBeInTheDocument();
    });

    it("a failed save shows the clear database message", async () => {
      page(true, () =>
        res(503, { error: SAVE_FAILED }),
      );
      render(
        <ToastProvider>
          <SettingsAccessPage />
        </ToastProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Resume login lock" }));
      fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
      expect(await screen.findByText(SAVE_FAILED)).toBeInTheDocument();
    });

    it("a network failure on save shows the same message", async () => {
      page(true, () => {
        throw new TypeError("Failed to fetch");
      });
      render(
        <ToastProvider>
          <SettingsAccessPage />
        </ToastProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Resume login lock" }));
      fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
      expect(await screen.findByText(SAVE_FAILED)).toBeInTheDocument();
    });

    it("loads the report once, not again on focus or tab switches", async () => {
      page(false);
      render(<SettingsAccessPage />);
      expect(await screen.findByText(/Mode:/)).toBeInTheDocument();
      await waitFor(() => expect(gateGets()).toBe(1));
      fireEvent.focus(window);
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((r) => setTimeout(r, 50));
      expect(gateGets()).toBe(1);
    });
  });
});
