import { NextRequest, NextResponse } from "next/server";
import { normalizeEmail } from "@/lib/access";
import type { ListRole } from "@/lib/access";
import {
  listApprovedUsers,
  upsertApprovedUser,
  removeApprovedUser,
} from "@/lib/db/approved-users";
import { requireAdmin, accessErrorResponse } from "@/lib/settings-access";

export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES: readonly string[] = ["admin", "editor", "viewer", "blocked"];

function bootstrapAdmins(): string[] {
  return (process.env.DASHBOARD_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => normalizeEmail(e))
    .filter((e) => e.length > 0);
}

function bad(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400 });
}

export async function GET(): Promise<NextResponse> {
  try {
    await requireAdmin();
    let users: Awaited<ReturnType<typeof listApprovedUsers>>;
    try {
      users = await listApprovedUsers();
    } catch (err) {
      // The env admins don't need Mongo: still show them, and say the list failed.
      console.error("[api/settings/access] approved-users list failed", err);
      return NextResponse.json({ users: [], bootstrapAdmins: bootstrapAdmins(), listError: true });
    }
    return NextResponse.json({
      users: users.map((u) => ({
        email: u.email,
        role: u.role,
        added_by: u.added_by,
        added_at: new Date(u.added_at).toISOString(),
      })),
      bootstrapAdmins: bootstrapAdmins(),
    });
  } catch (err) {
    return accessErrorResponse(err);
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const admin = await requireAdmin();
    const body = (await req.json().catch(() => ({}))) as {
      email?: unknown;
      role?: unknown;
    };
    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
    if (!EMAIL_RE.test(email)) return bad("Enter a valid email");
    if (typeof body.role !== "string" || !ROLES.includes(body.role)) {
      return bad("Role must be admin, editor, viewer or blocked");
    }
    const role = body.role as ListRole;

    if (role === "blocked") {
      // The env check runs first, so a block on a bootstrap admin would do
      // nothing; refuse it rather than show a block that isn't one.
      if (bootstrapAdmins().includes(email)) {
        return bad("A bootstrap admin can't be blocked; remove them from DASHBOARD_ADMIN_EMAILS first");
      }
      if (email === admin.email) return bad("You can't block yourself");
    }

    if (role !== "admin") {
      const users = await listApprovedUsers();
      const bootstrap = bootstrapAdmins();
      const admins = new Set([
        ...bootstrap,
        ...users.filter((u) => u.role === "admin").map((u) => normalizeEmail(u.email)),
      ]);
      // Only a list-row admin can be downgraded; a bootstrap admin stays admin.
      if (!bootstrap.includes(email)) admins.delete(email);
      if (admins.size === 0) return bad("There must be at least one admin");
    }

    await upsertApprovedUser(email, role, admin.email);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return accessErrorResponse(err);
  }
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  try {
    const admin = await requireAdmin();
    const email = normalizeEmail(req.nextUrl.searchParams.get("email") ?? "");
    if (!EMAIL_RE.test(email)) return bad("Enter a valid email");
    if (email === admin.email) return bad("You can't remove yourself");

    const users = await listApprovedUsers();
    const bootstrap = bootstrapAdmins();
    const admins = new Set([
      ...bootstrap,
      ...users.filter((u) => u.role === "admin").map((u) => normalizeEmail(u.email)),
    ]);
    if (!bootstrap.includes(email)) admins.delete(email);
    if (admins.size === 0) return bad("There must be at least one admin");

    await removeApprovedUser(email);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return accessErrorResponse(err);
  }
}
