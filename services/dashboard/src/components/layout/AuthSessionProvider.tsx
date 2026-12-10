"use client";

import { SessionProvider } from "next-auth/react";

/**
 * Client wrapper so the server root layout can provide next-auth's session
 * context (`useSession`) to client components such as the Sidebar.
 *
 * No refetch on window focus and no polling: only the Sidebar reads the
 * session (to show who is signed in), and the login gate checks every page
 * and API request itself, so nothing depends on a fresh client copy. Focus
 * refetches were only extra server requests.
 */
export function AuthSessionProvider({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <SessionProvider refetchOnWindowFocus={false} refetchInterval={0}>
      {children}
    </SessionProvider>
  );
}
