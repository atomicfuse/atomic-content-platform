import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { resolveAccess } from "@/lib/access";

/** An error that maps straight to an HTTP status. */
export class AccessHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Settings → Access routes need an admin whatever `AUTH_GATE_MODE` is, so
 * they resolve the session email themselves (the mode-relaxed `requireRole`
 * would let anyone in during log mode). Throws 401 with no session, 403 for
 * non-admins.
 */
export async function requireAdmin(): Promise<{ email: string }> {
  const session = await auth();
  const email = session?.user?.email?.trim().toLowerCase();
  if (!email) throw new AccessHttpError(401, "Sign in required");
  const access = await resolveAccess(email);
  if (!access.allowed || access.role !== "admin") {
    throw new AccessHttpError(403, "Admin access required");
  }
  return { email };
}

/** Turn a thrown error into a JSON response (unknown errors become 500). */
export function accessErrorResponse(err: unknown): NextResponse {
  if (err instanceof AccessHttpError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  console.error("[api/settings/access] error", err);
  return NextResponse.json({ error: "Something went wrong" }, { status: 500 });
}
