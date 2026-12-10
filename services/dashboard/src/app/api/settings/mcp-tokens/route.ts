import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { createPersonalToken, listPersonalTokens, revokeToken } from "@/lib/mcp/tokens";

export const dynamic = "force-dynamic";

const MAX_LABEL = 80;

/** Any signed-in person manages only their own tokens. */
async function signedInEmail(): Promise<string | null> {
  const session = await auth();
  return session?.user?.email?.trim().toLowerCase() || null;
}

const unauthorized = (): NextResponse =>
  NextResponse.json({ error: "Sign in required" }, { status: 401 });

export async function GET(): Promise<NextResponse> {
  const email = await signedInEmail();
  if (!email) return unauthorized();
  const tokens = await listPersonalTokens(email);
  return NextResponse.json({
    tokens: tokens.map((t) => ({
      id: t.id,
      label: t.label,
      created_at: t.created_at,
      last_used_at: t.last_used_at,
      expires_at: t.expires_at,
    })),
  });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const email = await signedInEmail();
  if (!email) return unauthorized();
  let label = "";
  try {
    const body = (await req.json()) as { label?: unknown };
    if (typeof body.label === "string") label = body.label.trim();
  } catch {
    // fall through to the 400 below
  }
  if (!label || label.length > MAX_LABEL) {
    return NextResponse.json(
      { error: `Give the token a name (1-${MAX_LABEL} characters)` },
      { status: 400 },
    );
  }
  // The raw token is returned here once and never stored.
  const { token, id } = await createPersonalToken(email, label);
  return NextResponse.json({ token, id });
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const email = await signedInEmail();
  if (!email) return unauthorized();
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
  const own = await listPersonalTokens(email);
  if (!own.some((t) => t.id === id)) {
    return NextResponse.json({ error: "Token not found" }, { status: 404 });
  }
  await revokeToken(id, email);
  return NextResponse.json({ ok: true });
}
