/**
 * Return `raw` only when it is a same-origin path (starts with a single `/`,
 * no scheme, no protocol-relative `//` or backslash form); otherwise "/".
 */
export function safeCallbackPath(raw: string | null): string {
  if (!raw) return "/";
  if (!raw.startsWith("/")) return "/";
  if (raw.startsWith("//") || raw.startsWith("/\\")) return "/";
  // Control characters (tab/newline) can be stripped by browsers, turning
  // "/\t/evil.com" into "//evil.com".
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) return "/";
  return raw;
}
