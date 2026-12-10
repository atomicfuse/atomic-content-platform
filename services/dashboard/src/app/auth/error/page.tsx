import Link from "next/link";

const ACCESS_DENIED_MESSAGE =
  "This Google account isn't approved for the Atomic dashboard. Ask an admin to add you.";

export default async function AuthErrorPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}): Promise<React.ReactElement> {
  const { error } = await searchParams;
  const denied = error === "AccessDenied";
  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--bg-primary)]">
      <div className="text-center space-y-4 max-w-md px-4">
        <h1 className="text-2xl font-bold text-error">
          {denied ? "Access Denied" : "Sign-in problem"}
        </h1>
        <p className="text-[var(--text-secondary)]">
          {denied ? ACCESS_DENIED_MESSAGE : "Something went wrong while signing in. Please try again."}
        </p>
        <Link
          href="/auth/signin"
          className="inline-block text-cyan hover:underline"
        >
          Try again
        </Link>
      </div>
    </div>
  );
}
