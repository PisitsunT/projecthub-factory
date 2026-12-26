import { NextResponse, type NextRequest } from "next/server";
import { can } from "@/lib/auth/owner";
import { auth, panelUser } from "@/lib/auth/server";

const LOGIN = "/auth/sign-in";
// The SDK middleware re-mints the cached session cookie that getSession alone cannot set from a proxy.
const refreshSession = auth.middleware({ loginUrl: LOGIN });

export async function proxy(request: NextRequest) {
  const user = await panelUser();
  if (can(user, "view")) return refreshSession(request);
  const api = request.nextUrl.pathname.startsWith("/api/");
  if (!user) {
    return api
      ? NextResponse.json({ error: "Unauthorized" }, { status: 401 })
      : NextResponse.redirect(new URL(LOGIN, request.url));
  }
  return api
    ? NextResponse.json({ error: "Forbidden" }, { status: 403 })
    : NextResponse.rewrite(new URL("/auth/forbidden", request.url), { status: 403 });
}

// Each exclusion ends at a path boundary, or at the .rsc and .segments/ suffixes Next adds for prerendered pages.
// Slack's routes have no session; each checks Slack's signature itself. Nor has the runners' API, which checks the machine's key,
// or api/runner/connect, where a machine only asks for one. The setup scripts hold nothing secret.
export const config = {
  matcher: ["/((?!(?:auth/sign-in|auth/sign-up|auth/forbidden|api/auth|api/slack|api/runner|setup\\.sh|setup\\.ps1|_next/static|_next/image|favicon\\.ico)(?:/|$|\\.rsc$|\\.segments/)).*)"],
};
