import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import type { NextAuthConfig, Profile } from "next-auth";
import { normalizeEmail, resolveAccess } from "@/lib/access";
import type { Role } from "@/lib/access";
import { recordGateEvent } from "@/lib/db/auth-gate-events";

type SignInDenial = "email-unverified" | "not-approved";

function recordSignIn(kind: "signed_in" | "denied_signin", email: string, reason?: SignInDenial): void {
  try {
    recordGateEvent({
      kind,
      who: normalizeEmail(email),
      method: "GET",
      path: "/auth/signin",
      ua: "",
      ...(reason ? { reason } : {}),
    });
  } catch {
    // reporting must never block a sign-in
  }
}

const COMPANY_DOMAIN = "atomiclabs.io";

/**
 * An @atomiclabs.io email should come from the atomiclabs.io Workspace
 * (`hd`). Log-only (Login Safety: nobody blocked by mistake); the access
 * rule itself stays email-based. Logs the hd only, never the email.
 */
function warnOnHdMismatch(email: string, profile: Profile): void {
  if (normalizeEmail(email).endsWith(`@${COMPANY_DOMAIN}`) && profile.hd !== COMPANY_DOMAIN) {
    console.warn("[auth] hd mismatch", { hd: profile.hd ?? null });
  }
}

export const authConfig: NextAuthConfig = {
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    }),
  ],
  callbacks: {
    async signIn({ profile }): Promise<boolean> {
      const email = profile?.email;
      if (!email) return false;
      // Google must have verified the email (missing counts as no).
      if (profile.email_verified !== true) {
        recordSignIn("denied_signin", email, "email-unverified");
        return false;
      }
      warnOnHdMismatch(email, profile);
      const { allowed } = await resolveAccess(email);
      if (allowed) recordSignIn("signed_in", email);
      else recordSignIn("denied_signin", email, "not-approved");
      return allowed;
    },
    // Runs inside the middleware on every gated request: stay cheap. Access is
    // looked up only at sign-in; the gate re-checks it per request anyway.
    async jwt({ token, user }): Promise<typeof token> {
      if (user) {
        const { role } = await resolveAccess(user.email);
        token.role = role;
      }
      return token;
    },
    session({ session, token }): typeof session {
      session.user.role = (token.role as Role | null | undefined) ?? null;
      return session;
    },
  },
  pages: {
    signIn: "/auth/signin",
    error: "/auth/error",
  },
};

export const { handlers, auth, signIn, signOut } = NextAuth(authConfig);
