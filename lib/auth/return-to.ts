// Where signing in leads. The page someone asked for travels in the sign-in address, which anyone can
// write, so only a page of this panel counts.

export const SIGN_IN = "/auth/sign-in";

const HERE = "http://panel.invalid";

/** The page `to` names, or the jobs page when it names none of the panel's. */
export function returnTo(to: unknown): string {
  // A browser reads "\" as "/" and drops tabs and line breaks, so "/\evil.com" would leave the panel.
  if (typeof to !== "string" || !to.startsWith("/") || /[\\\u0000-\u001f]/.test(to)) return "/";
  const url = URL.parse(to, HERE);
  if (!url || url.origin !== HERE || /^\/(auth|api)(\/|$)/.test(url.pathname)) return "/";
  // Next's own, for a page fetched in the background.
  url.searchParams.delete("_rsc");
  const path = `${url.pathname}${url.search}`;
  // "/x/..//evil.com" only turns into another site's address once its dots are resolved.
  return path.startsWith("//") ? "/" : path;
}

/** The sign-in page that leads back to `to`. */
export function signInPath(to: string): string {
  const page = returnTo(to);
  return page === "/" ? SIGN_IN : `${SIGN_IN}?${new URLSearchParams({ to: page })}`;
}

/** The task a page shows, for the sign-in page to name. */
export function taskOf(to: string): string | undefined {
  const url = new URL(returnTo(to), HERE);
  const key = /^\/tasks\/([^/]+)$/.exec(url.pathname)?.[1] ?? url.searchParams.get("task");
  return key && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(key) ? key : undefined;
}
