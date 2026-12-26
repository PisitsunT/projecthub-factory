import "./test-guard";
import assert from "node:assert/strict";
import { NextRequest, NextResponse } from "next/server";

const CONFIGURED = "admin@example.com";
process.env.FACTORY_ADMIN_EMAILS = CONFIGURED;
process.env.NEON_AUTH_BASE_URL ??= "https://auth.invalid/neondb/auth";
process.env.NEON_AUTH_COOKIE_SECRET ??= "x".repeat(32);

const { auth, assertAdmin } = await import("../lib/auth/server");
const REFRESHED = "x-session-refreshed";
Object.assign(auth, {
  middleware: () => async () => NextResponse.next({ headers: { [REFRESHED]: "1" } }),
});
const { proxy, config } = await import("../proxy");

const { db } = await import("../db/client");
const { members, projectMembers, projects } = await import("../db/schema");
const { eq } = await import("drizzle-orm");
const PROJECT = "proxy-project";
const ADDED = "proxy-added@example.com";
const OWNER = "proxy-owner@example.com";
const MEMBER = "proxy-member@example.com";
const VIEWER = "proxy-viewer@example.com";
const clean = async () => {
  await db.delete(projects).where(eq(projects.id, PROJECT));
  await db.delete(members).where(eq(members.email, ADDED));
};
await clean();
await db.insert(members).values({ email: ADDED, role: "admin", updated_by: CONFIGURED });
await db.insert(projects).values({ id: PROJECT, name: "Proxy", updated_by: CONFIGURED });
await db.insert(projectMembers).values([
  { project_id: PROJECT, email: OWNER, role: "owner", updated_by: CONFIGURED },
  { project_id: PROJECT, email: MEMBER, role: "member", updated_by: CONFIGURED },
  { project_id: PROJECT, email: VIEWER, role: "viewer", updated_by: CONFIGURED },
]);

type Session = { user: { email: string; emailVerified: boolean } };
type Who = "anonymous" | "stranger" | "unverified" | "unverifiedMember" | "owner" | "member" | "viewer" | "added" | "admin";
const SESSIONS: Record<Who, Session | null> = {
  anonymous: null,
  // What a session says of its own access counts for nothing.
  stranger: { user: { email: "stranger@example.com", emailVerified: true, access: { admin: true, projects: [] }, role: "admin" } } as Session,
  unverified: { user: { email: CONFIGURED, emailVerified: false } },
  unverifiedMember: { user: { email: MEMBER, emailVerified: false } },
  owner: { user: { email: OWNER, emailVerified: true } },
  member: { user: { email: "Proxy-Member@Example.com", emailVerified: true } },
  viewer: { user: { email: VIEWER, emailVerified: true } },
  added: { user: { email: ADDED, emailVerified: true } },
  admin: { user: { email: CONFIGURED.toUpperCase(), emailVerified: true } },
};
function signInAs(who: Who) {
  Object.assign(auth, { getSession: async () => ({ data: SESSIONS[who], error: null }) });
}

async function request(who: Who, path: string, method = "GET") {
  signInAs(who);
  return proxy(new NextRequest(`http://localhost:3000${path}`, { method }));
}

const anonymousPage = await request("anonymous", "/");
assert.equal(anonymousPage.status, 307, "a page without a session redirects");
assert.equal(anonymousPage.headers.get("location"), "http://localhost:3000/auth/sign-in");
assert.equal(
  (await request("anonymous", "/tasks/TASK-14?from=slack")).headers.get("location"),
  "http://localhost:3000/auth/sign-in?to=%2Ftasks%2FTASK-14%3Ffrom%3Dslack",
  "signing in leads back to the page that was asked for",
);
assert.equal((await request("anonymous", "//evil.example/x")).headers.get("location"), "http://localhost:3000/auth/sign-in", "and never to another site");

const anonymousSeal = await request("anonymous", "/api/live/runs", "POST");
assert.equal(anonymousSeal.status, 401, "a live route without a session is unauthorized");
assert.deepEqual(await anonymousSeal.json(), { error: "Unauthorized" });
assert.equal(anonymousSeal.headers.get(REFRESHED), null);

for (const who of ["stranger", "unverified", "unverifiedMember"] as const) {
  const page = await request(who, "/");
  assert.equal(page.status, 403, `a page request from the ${who} account is forbidden`);
  assert.equal(page.headers.get("x-middleware-rewrite"), "http://localhost:3000/auth/forbidden", `the ${who} account sees the forbidden page`);
  assert.equal(page.headers.get(REFRESHED), null);

  const seal = await request(who, "/api/live/runs", "POST");
  assert.equal(seal.status, 403, `a live route request from the ${who} account is forbidden`);
  assert.deepEqual(await seal.json(), { error: "Forbidden" });
}

for (const who of ["admin", "added", "owner", "member", "viewer"] as const) {
  for (const path of ["/", "/api/live/runs"]) {
    const response = await request(who, path, path.startsWith("/api/") ? "POST" : "GET");
    assert.equal(response.status, 200, `the ${who} passes through ${path}`);
    assert.equal(response.headers.get(REFRESHED), "1", `the ${who} reaches ${path} through the session refresh`);
  }
}

const matcher = new RegExp(`^${config.matcher[0]}$`);
for (const path of ["/", "/api/live/runs", "/api/live/jobs/FAC-7/stages", "/machines", "/projects", "/authors", "/auth/settings", "/auth/sign-in-evil", "/auth/sign-upx", "/auth/forbiddenx", "/favicon.icox", "/faviconxico", "/api/authx", "/api/slackx", "/api/runnerx", "/_next/staticx", "/auth/sign-in.evil", "/setup", "/setup.shx", "/setupxps1"]) {
  assert.ok(matcher.test(path), `the proxy guards ${path}`);
}
for (const path of ["/auth/sign-in", "/auth/sign-in/", "/auth/sign-in.rsc", "/auth/sign-in.segments/_tree.segment.rsc", "/auth/sign-up", "/auth/forbidden", "/api/auth/sign-in/email", "/api/slack/interactions", "/api/slack/commands", "/api/runner/jobs.find", "/api/runner/connect", "/setup.sh", "/setup.ps1", "/_next/static/chunk.js", "/_next/image", "/favicon.ico"]) {
  assert.ok(!matcher.test(path), `the proxy lets ${path} through without a session`);
}

for (const who of ["anonymous", "stranger", "unverified", "owner", "member", "viewer"] as const) {
  signInAs(who);
  await assert.rejects(assertAdmin(), /an admin session is required/, `the seal refuses ${who}`);
}
const { load, runJob, runsQuery, sealedResponse } = await import("../lib/live-queries");
signInAs("unverified");
await assert.rejects(sealedResponse(runsQuery("all")), /panel session is required/, "an unverified admin gets no sealed query");
await assert.rejects(load(runsQuery("all")), /panel session is required/, "an unverified admin gets no rows or sealed query");
for (const who of ["anonymous", "stranger", "unverified", "unverifiedMember"] as const) {
  signInAs(who);
  await assert.rejects(runJob("no-such-session"), /panel session is required/, `the job lookup refuses ${who}`);
}
for (const who of ["owner", "member", "viewer"] as const) {
  signInAs(who);
  assert.equal((await sealedResponse(runsQuery("all"))).status, 200, `the ${who} gets a sealed query`);
}
for (const who of ["added", "admin"] as const) {
  signInAs(who);
  await assertAdmin();
  assert.deepEqual(await runJob("no-such-session"), { jobKey: undefined, jobId: undefined }, `the ${who} can look up a run's job`);
}
const sealed = await sealedResponse(runsQuery("all"));
assert.equal(sealed.status, 200, "the verified admin gets a sealed query");
assert.equal(sealed.headers.get("cache-control"), "no-store");

// Someone off their last project, or no admin any more, is out at their next request.
await clean();
for (const who of ["owner", "member", "viewer", "added"] as const) {
  assert.equal((await request(who, "/")).status, 403, `the removed ${who} is forbidden`);
  await assert.rejects(sealedResponse(runsQuery("all")), /panel session is required/, "and gets no sealed query");
}

console.log("proxy regressions passed");
process.exit(0);
