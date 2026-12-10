import { NextRequest, NextResponse } from "next/server";
import { resolveAccess } from "@/lib/access";
import { gateMode } from "@/lib/auth-gate";
import {
  listGateEvents,
  readGatePauseState,
  setGatePaused,
} from "@/lib/db/auth-gate-events";
import type { GateEventRow } from "@/lib/db/auth-gate-events";
import { requireAdmin, accessErrorResponse, AccessHttpError } from "@/lib/settings-access";

export const dynamic = "force-dynamic";

const REPORT_DAYS = 3;
const SIGNED_IN_DAYS = 30;
const SAVE_FAILED =
  "Couldn't save. The database didn't answer, so the lock is unchanged. Try again.";

interface GatePath {
  method: string;
  path: string;
  kind: GateEventRow["kind"];
  count: number;
  lastSeen: string;
  /** Why an allowed caller was refused, e.g. `viewer-write`. */
  reason?: GateEventRow["reason"];
}

interface GateWho {
  who: string;
  /** This person has signed in at least once in the window. */
  signedIn: boolean;
  /** True when `who` is an email that may use the dashboard today. */
  approved: boolean;
  count: number;
  lastSeen: string;
  paths: GatePath[];
}

function isEmail(who: string): boolean {
  return who.includes("@");
}

export async function GET(): Promise<NextResponse> {
  try {
    await requireAdmin();
    // Two queries: sign-ins keep 30 days and must never be pushed out of the
    // row limit by would-block noise (bots), so they're fetched on their own.
    // `paused` is null when the lookup failed or timed out: the page shows
    // "unknown", never a wrong "not paused". (The gate itself still treats a
    // failed lookup as not paused.)
    const [signIns, blocks, { paused }] = await Promise.all([
      listGateEvents({ sinceDays: SIGNED_IN_DAYS, kinds: ["signed_in", "denied_signin"] }),
      listGateEvents({ sinceDays: REPORT_DAYS, kinds: ["would-block", "blocked"] }),
      readGatePauseState(),
    ]);
    const rows = [...signIns, ...blocks];
    const reportSince = Date.now() - REPORT_DAYS * 24 * 60 * 60 * 1000;

    const signedInWho = new Set(
      rows.filter((r) => r.kind === "signed_in").map((r) => r.who),
    );
    const byWho = new Map<string, GateWho>();
    for (const r of rows) {
      const seen = new Date(r.last_seen);
      // Would-block rows are limited to the report window; sign-ins keep 30 days.
      if (r.kind !== "signed_in" && seen.getTime() < reportSince) continue;
      let entry = byWho.get(r.who);
      if (!entry) {
        entry = {
          who: r.who,
          signedIn: signedInWho.has(r.who),
          approved: false,
          count: 0,
          lastSeen: seen.toISOString(),
          paths: [],
        };
        byWho.set(r.who, entry);
      }
      entry.count += r.count;
      if (seen.toISOString() > entry.lastSeen) entry.lastSeen = seen.toISOString();
      const existing = entry.paths.find(
        (p) => p.method === r.method && p.path === r.path && p.kind === r.kind,
      );
      if (existing) {
        existing.count += r.count;
        if (seen.toISOString() > existing.lastSeen) existing.lastSeen = seen.toISOString();
      } else {
        entry.paths.push({
          method: r.method,
          path: r.path,
          kind: r.kind,
          count: r.count,
          lastSeen: seen.toISOString(),
          ...(r.reason ? { reason: r.reason } : {}),
        });
      }
    }

    const events = [...byWho.values()];
    await Promise.all(
      events.map(async (e) => {
        if (!isEmail(e.who)) return;
        try {
          e.approved = (await resolveAccess(e.who)).allowed;
        } catch {
          e.approved = false;
        }
      }),
    );
    events.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));

    return NextResponse.json({
      mode: gateMode(process.env.AUTH_GATE_MODE),
      paused,
      events,
    });
  } catch (err) {
    return accessErrorResponse(err);
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const admin = await requireAdmin();
    const body = (await req.json().catch(() => ({}))) as { paused?: unknown };
    if (typeof body.paused !== "boolean") {
      return NextResponse.json({ error: "paused must be true or false" }, { status: 400 });
    }
    await setGatePaused(body.paused, admin.email);
    return NextResponse.json({ ok: true, paused: body.paused });
  } catch (err) {
    if (err instanceof AccessHttpError) return accessErrorResponse(err);
    // The write failed: the switch is unchanged. Say so plainly.
    console.error("[api/settings/access/gate] pause save failed", err);
    return NextResponse.json({ error: SAVE_FAILED }, { status: 503 });
  }
}
