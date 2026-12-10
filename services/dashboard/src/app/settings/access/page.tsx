"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";

type Role = "admin" | "editor" | "viewer" | "blocked";
type GateMode = "off" | "log" | "enforce";

interface AccessUser {
  email: string;
  role: Role;
  added_by: string;
  added_at: string;
}
interface AccessList {
  users: AccessUser[];
  bootstrapAdmins: string[];
  /** The approved-people list couldn't be read; `users` is empty, env admins are real. */
  listError?: boolean;
}
interface GatePath {
  method: string;
  path: string;
  kind: "would-block" | "blocked" | "signed_in" | "denied_signin";
  count: number;
  lastSeen: string;
  reason?: "viewer-write" | "email-unverified" | "not-approved";
}
interface GateWho {
  who: string;
  signedIn: boolean;
  approved: boolean;
  count: number;
  lastSeen: string;
  paths: GatePath[];
}
interface GateReport {
  mode: GateMode;
  /** `null`: the server couldn't read the pause switch. Never shown as "not paused". */
  paused: boolean | null;
  events: GateWho[];
}

const ROLE_OPTIONS = [
  { value: "admin", label: "Admin" },
  { value: "editor", label: "Editor" },
  { value: "viewer", label: "Viewer" },
  { value: "blocked", label: "Blocked (no access)" },
];

const BLOCK_CONFIRM = (who: string): string =>
  `Block ${who}? This person loses all access, including Claude/MCP, within a minute.`;

const PAUSE_SAVE_FAILED =
  "Couldn't save. The database didn't answer, so the lock is unchanged. Try again.";

const MODE_TEXT: Record<GateMode, string> = {
  off: "Off: no requests are checked.",
  log: "Log only: nobody is blocked; we record who would be.",
  enforce: "Enforce: people who are not approved are blocked.",
};

function fmt(iso: string): string {
  return new Date(iso).toLocaleString();
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString();
}

const REVOKE_ALL_CONFIRM = (who: string): string =>
  `Revoke all MCP tokens for ${who}? Their Claude connections and personal tokens stop working straight away. They can connect again unless you also block them.`;

const REASON_TEXT: Record<NonNullable<GatePath["reason"]>, string> = {
  "viewer-write": "view-only",
  "email-unverified": "Google email not verified",
  "not-approved": "not approved",
};

function isBlockKind(k: GatePath["kind"]): boolean {
  return k !== "signed_in";
}

interface McpTokenRow {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  expires_at?: string;
}
interface McpActivityRow {
  email: string;
  tool: string;
  ok: boolean;
  error?: string;
  at: string;
}

/** A section that couldn't load: never shown as an empty list. */
function LoadFailed({ onRetry }: { onRetry: () => void }): React.ReactElement {
  return (
    <div role="alert" className="flex items-center gap-3 rounded-lg border border-error/40 p-3 text-sm">
      <span className="text-error">Couldn&apos;t load.</span>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

const SECTION_TH = "text-left px-3 py-2 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]";
const SECTION_TD = "px-3 py-2 text-sm";

function McpTokensSection(): React.ReactElement {
  const { toast } = useToast();
  const [tokens, setTokens] = useState<McpTokenRow[]>([]);
  const [tokensFailed, setTokensFailed] = useState(false);
  const [tokensLoaded, setTokensLoaded] = useState(false);
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/api/settings/mcp-tokens");
      if (!res.ok) throw new Error(`tokens ${res.status}`);
      setTokens(((await res.json()) as { tokens?: McpTokenRow[] }).tokens ?? []);
      setTokensFailed(false);
      setTokensLoaded(true);
    } catch {
      setTokensFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async (): Promise<void> => {
    setCreating(true);
    try {
      const res = await fetch("/api/settings/mcp-tokens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      });
      const data = (await res.json()) as { token?: string; error?: string };
      if (!res.ok || !data.token) {
        toast(data.error ?? "Failed to create the token", "error");
      } else {
        setFresh(data.token);
        setLabel("");
        await load();
      }
    } catch {
      toast("Failed to create the token", "error");
    }
    setCreating(false);
  };

  const copy = async (): Promise<void> => {
    if (!fresh) return;
    try {
      await navigator.clipboard.writeText(fresh);
      toast("Copied", "success");
    } catch {
      toast("Could not copy. Select the token and copy it by hand.", "error");
    }
  };

  const revoke = async (t: McpTokenRow): Promise<void> => {
    if (!window.confirm(`Revoke "${t.label}"? Anything using it stops working straight away.`)) return;
    try {
      const res = await fetch(`/api/settings/mcp-tokens?id=${encodeURIComponent(t.id)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("revoke failed");
      toast("Revoked", "success");
      await load();
    } catch {
      toast("Failed to revoke", "error");
    }
  };

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">My MCP tokens (for Claude Code)</h2>
        <p className="text-sm text-[var(--text-secondary)] mt-1">
          A token lets Claude Code act as you on the Site Platform MCP. Tokens expire after 90 days.
          Claude desktop and claude.ai do not need one: they sign in with Google. See the guide page
          &quot;Site Platform MCP&quot;.
        </p>
      </div>

      {fresh && (
        <div className="rounded-lg border border-[var(--border-primary)] p-3 space-y-2">
          <p className="text-sm font-semibold">Your new token</p>
          <code className="block break-all text-xs font-mono bg-[var(--bg-secondary)] rounded p-2">
            {fresh}
          </code>
          <p className="text-sm text-[var(--text-secondary)]">You won&apos;t see this again.</p>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => void copy()}>
              Copy
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setFresh(null)}>
              Done
            </Button>
          </div>
        </div>
      )}

      {tokensFailed ? (
        <LoadFailed onRetry={() => void load()} />
      ) : (
      <table className="w-full">
        <thead>
          <tr>
            <th className={SECTION_TH}>Name</th>
            <th className={SECTION_TH}>Created</th>
            <th className={SECTION_TH}>Last used</th>
            <th className={SECTION_TH}>Expires</th>
            <th className={SECTION_TH} />
          </tr>
        </thead>
        <tbody>
          {tokens.map((t) => (
            <tr key={t.id} className="border-t border-[var(--border-secondary)]">
              <td className={SECTION_TD}>{t.label}</td>
              <td className={SECTION_TD}>{fmt(t.created_at)}</td>
              <td className={SECTION_TD}>{t.last_used_at ? fmt(t.last_used_at) : "Never"}</td>
              <td className={SECTION_TD}>{t.expires_at ? fmtDate(t.expires_at) : ""}</td>
              <td className={SECTION_TD}>
                <Button size="sm" variant="ghost" onClick={() => void revoke(t)}>
                  Revoke
                </Button>
              </td>
            </tr>
          ))}
          {tokensLoaded && tokens.length === 0 && (
            <tr>
              <td className={SECTION_TD} colSpan={5}>
                <span className="text-[var(--text-secondary)]">You have no tokens yet.</span>
              </td>
            </tr>
          )}
        </tbody>
      </table>
      )}

      <div className="flex items-end gap-3">
        <div className="flex-1">
          <Input
            label="Name"
            placeholder="My laptop"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>
        <Button onClick={() => void create()} loading={creating} disabled={!label.trim()}>
          Create token
        </Button>
      </div>
    </section>
  );
}

function McpActivitySection(): React.ReactElement {
  const [rows, setRows] = useState<McpActivityRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetch("/api/settings/mcp-activity");
      if (!res.ok) throw new Error(`activity ${res.status}`);
      setRows(((await res.json()) as { rows?: McpActivityRow[] }).rows ?? []);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Recent MCP activity</h2>
        <p className="text-sm text-[var(--text-secondary)] mt-1">
          The last 100 things people asked Claude to do through the Site Platform MCP.
        </p>
      </div>
      {failed ? (
        <LoadFailed onRetry={() => void load()} />
      ) : (
      <table className="w-full">
        <thead>
          <tr>
            <th className={SECTION_TH}>Who</th>
            <th className={SECTION_TH}>Tool</th>
            <th className={SECTION_TH}>Result</th>
            <th className={SECTION_TH}>When</th>
          </tr>
        </thead>
        <tbody>
          {(rows ?? []).map((r, i) => (
            <tr key={`${r.at}-${i}`} className="border-t border-[var(--border-secondary)]">
              <td className={SECTION_TD}>{r.email}</td>
              <td className={`${SECTION_TD} font-mono text-xs`}>{r.tool}</td>
              <td className={SECTION_TD}>
                {r.ok ? "OK" : <span className="text-error">Failed{r.error ? `: ${r.error}` : ""}</span>}
              </td>
              <td className={SECTION_TD}>{fmt(r.at)}</td>
            </tr>
          ))}
          {rows !== null && rows.length === 0 && (
            <tr>
              <td className={SECTION_TD} colSpan={4}>
                <span className="text-[var(--text-secondary)]">No activity yet.</span>
              </td>
            </tr>
          )}
        </tbody>
      </table>
      )}
    </section>
  );
}

export default function SettingsAccessPage(): React.ReactElement {
  const { toast } = useToast();
  const [list, setList] = useState<AccessList | null>(null);
  const [gate, setGate] = useState<GateReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [signInNeeded, setSignInNeeded] = useState(false);
  /** Set when the list or the report failed (not 401/403): never shown as empty tables. */
  const [loadError, setLoadError] = useState<{ bootstrapAdmins: string[] | null } | null>(null);

  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [adding, setAdding] = useState(false);
  const [confirmPause, setConfirmPause] = useState<boolean | null>(null);
  const [pauseSaving, setPauseSaving] = useState(false);
  const [revokeEmail, setRevokeEmail] = useState("");
  const [revoking, setRevoking] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (): Promise<void> => {
    let access: AccessList | null = null;
    try {
      const [a, g] = await Promise.all([
        fetch("/api/settings/access"),
        fetch("/api/settings/access/gate"),
      ]);
      if (a.status === 401 || g.status === 401) {
        setSignInNeeded(true);
        setLoading(false);
        return;
      }
      if (a.status === 403 || g.status === 403) {
        setForbidden(true);
        setLoading(false);
        return;
      }
      if (a.ok) access = (await a.json()) as AccessList;
      if (!a.ok || !g.ok) throw new Error(`access ${a.status}, gate ${g.status}`);
      const report = (await g.json()) as GateReport;
      setList(access);
      setGate(report);
      setLoadError(null);
    } catch {
      setLoadError({ bootstrapAdmins: access?.bootstrapAdmins ?? null });
    }
    setLoading(false);
  }, []);

  const retry = (): void => {
    setLoading(true);
    void load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  const add = async (): Promise<void> => {
    if (role === "blocked" && !window.confirm(BLOCK_CONFIRM(email.trim()))) return;
    setAdding(true);
    try {
      const res = await fetch("/api/settings/access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, role }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        toast(data.error ?? "Failed to add", "error");
      } else {
        toast("Saved", "success");
        setEmail("");
        await load();
      }
    } catch {
      toast("Failed to add", "error");
    }
    setAdding(false);
  };

  const remove = async (target: string, targetRole: Role): Promise<void> => {
    const company = target.endsWith("@atomiclabs.io");
    const question =
      targetRole === "blocked"
        ? company
          ? `Unblock ${target}? They can sign in again as editor within a minute.`
          : `Remove ${target} from the list? They still can't sign in unless you add them again.`
        : company
          ? `Remove ${target}? This only resets them to editor. Everyone with an @atomiclabs.io Google account can sign in unless blocked.`
          : `Remove ${target}? This cuts their access within a minute.`;
    if (!window.confirm(question)) return;
    try {
      const res = await fetch(
        `/api/settings/access?email=${encodeURIComponent(target)}`,
        { method: "DELETE" },
      );
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        toast(data.error ?? "Failed to remove", "error");
        return;
      }
      toast("Removed", "success");
      await load();
    } catch {
      toast("Failed to remove", "error");
    }
  };

  /** Offboarding: revoke every MCP token one person holds. */
  const revokeAllMcp = async (target: string): Promise<boolean> => {
    const who = target.trim();
    if (!who || !window.confirm(REVOKE_ALL_CONFIRM(who))) return false;
    setRevoking(true);
    try {
      const res = await fetch(`/api/settings/mcp-tokens/all?email=${encodeURIComponent(who)}`, {
        method: "DELETE",
      });
      const data = (await res.json()) as { revoked?: number; error?: string };
      if (!res.ok) {
        toast(data.error ?? "Failed to revoke the tokens", "error");
        return false;
      }
      const n = data.revoked ?? 0;
      toast(`Revoked ${n} MCP token${n === 1 ? "" : "s"} for ${who}`, "success");
      return true;
    } catch {
      toast("Failed to revoke the tokens", "error");
      return false;
    } finally {
      setRevoking(false);
    }
  };

  const approve = (who: string): void => {
    // Pre-fills the add form only. The admin still clicks Add.
    setEmail(who);
    setRole("editor");
    emailRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    emailRef.current?.focus();
  };

  const applyPause = async (paused: boolean): Promise<void> => {
    setPauseSaving(true);
    try {
      const res = await fetch("/api/settings/access/gate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused }),
      });
      if (!res.ok) {
        // A 4xx carries its own reason (e.g. not an admin); anything else
        // means the write didn't happen.
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        const clientError = res.status >= 400 && res.status < 500 && data.error;
        toast(clientError || PAUSE_SAVE_FAILED, "error");
      } else {
        toast(paused ? "Login lock paused" : "Login lock resumed", "success");
        setConfirmPause(null);
        await load();
      }
    } catch {
      toast(PAUSE_SAVE_FAILED, "error");
    }
    setPauseSaving(false);
  };

  if (loading) {
    return <p className="text-sm text-[var(--text-secondary)]">Loading...</p>;
  }
  if (signInNeeded) {
    return (
      <div className="text-sm text-[var(--text-secondary)] space-y-2">
        <p>Please sign in to see this page.</p>
        <Link
          href={`/auth/signin?callbackUrl=${encodeURIComponent("/settings/access")}`}
          className="text-cyan hover:underline"
        >
          Sign in
        </Link>
      </div>
    );
  }
  if (forbidden) {
    return (
      <div className="space-y-8 max-w-4xl">
        <p className="text-sm text-[var(--text-secondary)]">
          Only admins can manage access.
        </p>
        <McpTokensSection />
      </div>
    );
  }

  /** The add/block form. Disabled while the list can't be read. */
  const addForm = (disabled: boolean): React.ReactElement => (
    <div className="flex items-end gap-3">
      <div className="flex-1">
        <Input
          ref={emailRef}
          label="Email"
          type="email"
          placeholder="friend@gmail.com"
          value={email}
          disabled={disabled}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <div className="w-40">
        <Select
          label="Role"
          options={ROLE_OPTIONS}
          value={role}
          disabled={disabled}
          onChange={(e) => setRole(e.target.value as Role)}
        />
      </div>
      <Button onClick={() => void add()} loading={adding} disabled={disabled || !email.trim()}>
        Add
      </Button>
    </div>
  );

  if (loadError) {
    const boot = loadError.bootstrapAdmins ?? [];
    return (
      <div className="space-y-8 max-w-4xl">
        <div role="alert" className="space-y-3 rounded-lg border border-error/40 p-4">
          <p className="text-sm font-semibold text-error">
            Couldn&apos;t load access settings (the database didn&apos;t answer). Nobody has been locked
            out; the login lock lets people in when it can&apos;t check.
          </p>
          {boot.length > 0 && (
            <p className="text-sm">
              Admins from the server settings: {boot.join(", ")}
            </p>
          )}
          <Button size="sm" onClick={retry}>
            Retry
          </Button>
        </div>

        <section className="space-y-4 rounded-lg border border-[var(--border-primary)] p-4">
          <div className="flex items-start justify-between gap-4">
            <h2 className="text-lg font-semibold">Login lock</h2>
            <Button variant="secondary" disabled>
              Pause login lock
            </Button>
          </div>
        </section>

        <section className="space-y-4">
          <h2 className="text-lg font-semibold">Approved people</h2>
          {addForm(true)}
        </section>

        <McpTokensSection />
        <McpActivitySection />
      </div>
    );
  }

  const listError = list?.listError === true;
  const wouldBlock = (gate?.events ?? [])
    .map((e) => ({ ...e, blockPaths: e.paths.filter((p) => isBlockKind(p.kind)) }))
    .filter((e) => e.blockPaths.length > 0);
  const signedIn = (gate?.events ?? []).filter((e) => e.signedIn);
  const approvedEmails = new Set(list?.users.map((u) => u.email) ?? []);

  const th = "text-left px-3 py-2 text-xs font-semibold uppercase tracking-wider text-[var(--text-secondary)]";
  const td = "px-3 py-2 text-sm";

  return (
    <div className="space-y-8 max-w-4xl">
      <section className="space-y-4 rounded-lg border border-[var(--border-primary)] p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">Login lock</h2>
            <p className="text-sm text-[var(--text-secondary)] mt-1">
              Mode: <strong>{gate?.mode ?? "unknown"}</strong>
              {gate ? `. ${MODE_TEXT[gate.mode]}` : ""}
            </p>
            {gate?.paused === true && (
              <p className="text-sm font-semibold text-error mt-1">
                Paused: nobody is blocked right now, whatever the mode.
              </p>
            )}
            {gate?.paused === null && (
              <p role="status" className="text-sm font-semibold text-error mt-1">
                Pause: unknown (couldn&apos;t check the database)
              </p>
            )}
          </div>
          {gate?.paused === null ? (
            // Unknown state: offer both, so an admin can still act either way.
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setConfirmPause(true)}>
                Pause login lock
              </Button>
              <Button variant="secondary" onClick={() => setConfirmPause(false)}>
                Resume login lock
              </Button>
            </div>
          ) : (
            <Button
              variant={gate?.paused ? "primary" : "secondary"}
              onClick={() => setConfirmPause(!gate?.paused)}
              disabled={!gate}
            >
              {gate?.paused ? "Resume login lock" : "Pause login lock"}
            </Button>
          )}
        </div>

        <div>
          <h3 className="text-sm font-semibold mb-2">{gate?.mode === "enforce" ? "Blocked (last 3 days)" : "Would have been blocked (last 3 days)"}</h3>
          {wouldBlock.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">Nobody. Nothing would have been blocked.</p>
          ) : (
            <table className="w-full">
              <thead>
                <tr>
                  <th className={th}>Who</th>
                  <th className={th}>What</th>
                  <th className={th}>How many</th>
                  <th className={th}>Last seen</th>
                  <th className={th} />
                </tr>
              </thead>
              <tbody>
                {wouldBlock.map((e) => {
                  const total = e.blockPaths.reduce((n, p) => n + p.count, 0);
                  const top = [...e.blockPaths].sort((a, b) => b.count - a.count);
                  const canApprove = e.who.includes("@") && !e.approved && !approvedEmails.has(e.who);
                  const triedSignIn = e.blockPaths.some((p) => p.kind === "denied_signin");
                  return (
                    <tr key={e.who} className="border-t border-[var(--border-secondary)] align-top">
                      <td className={td}>
                        {e.who}
                        {triedSignIn && !e.approved ? (
                          <span className="ml-2 text-xs text-error">Tried to sign in, not approved</span>
                        ) : (
                          e.signedIn && (
                            <span className="ml-2 text-xs text-[var(--text-secondary)]">signed in</span>
                          )
                        )}
                      </td>
                      <td className={td}>
                        {top.slice(0, 3).map((p) => (
                          <div key={`${p.method} ${p.path} ${p.kind}`} className="font-mono text-xs">
                            {p.method} {p.path}
                            {p.reason && (
                              <span className="ml-2 font-sans text-[var(--text-secondary)]">
                                {REASON_TEXT[p.reason]}
                              </span>
                            )}
                          </div>
                        ))}
                        {top.length > 3 && (
                          <div className="text-xs text-[var(--text-secondary)]">+{top.length - 3} more</div>
                        )}
                      </td>
                      <td className={td}>{total}</td>
                      <td className={td}>{fmt(e.lastSeen)}</td>
                      <td className={td}>
                        {canApprove && (
                          <Button size="sm" variant="secondary" onClick={() => approve(e.who)}>
                            Approve
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div>
          <h3 className="text-sm font-semibold mb-2">Signed in OK</h3>
          {signedIn.length === 0 ? (
            <p className="text-sm text-[var(--text-secondary)]">Nobody has signed in yet.</p>
          ) : (
            <ul className="text-sm space-y-1">
              {signedIn.map((e) => {
                const last = e.paths.filter((p) => p.kind === "signed_in").map((p) => p.lastSeen).sort().pop() ?? e.lastSeen;
                return (
                  <li key={e.who}>
                    {e.who} <span className="text-[var(--text-secondary)]">last signed in {fmt(last)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <section className="space-y-4">
        <div>
          <h2 className="text-lg font-semibold">Approved people</h2>
          <p className="text-sm text-[var(--text-secondary)] mt-1">
            Anyone with an @atomiclabs.io Google account can sign in as editor. Add other Google accounts here,
            or block someone (an @atomiclabs.io account included) to take all their access away.
          </p>
        </div>

        {listError && (
          <p role="alert" className="text-sm text-error">
            Couldn&apos;t read the approved-people list (the database didn&apos;t answer). Only the admins
            from the server settings are shown; adding people is off until it loads.{" "}
            <button type="button" className="underline" onClick={retry}>
              Retry
            </button>
          </p>
        )}

        <table className="w-full">
          <thead>
            <tr>
              <th className={th}>Email</th>
              <th className={th}>Role</th>
              <th className={th}>Added by</th>
              <th className={th}>Added at</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {(list?.bootstrapAdmins ?? []).map((b) => (
              <tr key={`boot-${b}`} className="border-t border-[var(--border-secondary)]">
                <td className={td}>{b}</td>
                <td className={td}>admin</td>
                <td className={td} colSpan={2}>
                  <span className="text-[var(--text-secondary)]">Set in the server settings (read-only)</span>
                </td>
                <td className={td}>
                  <Button size="sm" variant="ghost" onClick={() => void revokeAllMcp(b)}>
                    Revoke all MCP tokens
                  </Button>
                </td>
              </tr>
            ))}
            {(list?.users ?? []).map((u) => (
              <tr key={u.email} className="border-t border-[var(--border-secondary)]">
                <td className={td}>{u.email}</td>
                <td className={td}>
                  {u.role === "blocked" ? <span className="text-error">blocked (no access)</span> : u.role}
                </td>
                <td className={td}>{u.added_by}</td>
                <td className={td}>{fmt(u.added_at)}</td>
                <td className={td}>
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => void remove(u.email, u.role)}>
                      {u.role === "blocked" ? "Unblock" : "Remove"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void revokeAllMcp(u.email)}>
                      Revoke all MCP tokens
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
            {!listError && (list?.users.length ?? 0) === 0 && (list?.bootstrapAdmins.length ?? 0) === 0 && (
              <tr>
                <td className={td} colSpan={5}>
                  <span className="text-[var(--text-secondary)]">No one added yet.</span>
                </td>
              </tr>
            )}
          </tbody>
        </table>

        {addForm(listError)}
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold">Revoke a person&apos;s MCP tokens</h3>
        <p className="text-sm text-[var(--text-secondary)]">
          For someone without a row above (for example an @atomiclabs.io person who is leaving).
        </p>
        <div className="flex items-end gap-3">
          <div className="flex-1">
            <Input
              id="revoke-mcp-email"
              label="Person's email"
              type="email"
              placeholder="staff@atomiclabs.io"
              value={revokeEmail}
              onChange={(e) => setRevokeEmail(e.target.value)}
            />
          </div>
          <Button
            variant="secondary"
            loading={revoking}
            disabled={!revokeEmail.trim()}
            onClick={() =>
              void revokeAllMcp(revokeEmail).then((ok) => {
                if (ok) setRevokeEmail("");
              })
            }
          >
            Revoke MCP tokens
          </Button>
        </div>
      </section>

      <McpTokensSection />
      <McpActivitySection />

      <Modal
        open={confirmPause !== null}
        onClose={() => setConfirmPause(null)}
        title={confirmPause ? "Pause the login lock?" : "Resume the login lock?"}
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-sm">
            {confirmPause
              ? "While paused, nobody is blocked, even if the mode is enforce. Blocked requests are only recorded. Takes effect within about 30 seconds."
              : "The lock goes back to its normal mode. In enforce mode, people who are not approved are blocked again within about 30 seconds."}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmPause(null)}>
              Cancel
            </Button>
            <Button
              loading={pauseSaving}
              onClick={() => void applyPause(confirmPause === true)}
            >
              {confirmPause ? "Pause" : "Resume"}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
