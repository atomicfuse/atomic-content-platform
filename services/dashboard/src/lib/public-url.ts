/**
 * The dashboard's public base URL: `AUTH_URL`, else `NEXTAUTH_URL`, with no
 * trailing slash; `""` when neither is set. Reduced to the origin, because
 * `AUTH_URL` may carry next-auth's `/api/auth` path and the dashboard has no
 * base path. The MCP OAuth issuer (`oauthBase()`) calls this.
 */
export function publicBaseUrl(): string {
  const raw = (process.env.AUTH_URL || process.env.NEXTAUTH_URL || "").trim();
  if (!raw) return "";
  try {
    return new URL(raw).origin;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}
