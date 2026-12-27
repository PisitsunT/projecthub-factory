import "./test-guard";
import assert from "node:assert/strict";
import { and, eq, inArray, like } from "drizzle-orm";
import type { JobRow } from "../db/schema";
import type { SessionUser } from "../lib/auth/owner";
import type { MergeDecision } from "../lib/merge-decision";

// Slack notifications, who gets them and how someone connects their account, against a fake Slack
// Web API: no request leaves this machine.

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;
const TOKEN = "xoxb-regression-token-0123456789";
const SIGNING = "regression-signing-secret-abcdef";
process.env.SLACK_SIGNING_SECRET = SIGNING;

const { db } = await import("../db/client");
const { jobs, notificationSettings, projectMembers, projects, repoSettings, runs, slackAccounts, slackCodes, slackMessages, slackPasses } = await import("../db/schema");
const { linearJob, usageRun } = await import("./fixtures");
const { withAccess } = await import("../lib/members");
const { inQuietHours, notificationConfigSchema, NOTIFICATIONS_ID, parseNotificationConfig, saveNotifications, DEFAULT_NOTIFICATIONS, SLACK_CODE_TTL_MS } = await import("../lib/notifications");
const { eventId, messageId, NOTIFY_WINDOW_MS, notifyEvents, redact, renderMessage, resolution, secretValues, SLACK_ACTION_IDS } = await import("../lib/slack");
const { connectText, disconnectSlack, finishConnecting, fixedAccount, mySlack, personOfSlack, sendTest, slackPeople, slackSetup, startConnecting } = await import("../lib/slack-accounts");
const { slackClient } = await import("../lib/slack-api");
const { notifyPass, notifySlack, POSTING_STALE_MS } = await import("../lib/slack-notifier");
const { requestedStop } = await import("../lib/stop");
const { serve } = await import("./serve");

// --- the fake Slack Web API
type Call = { method: string; params: Record<string, string>; auth: string | null; at: number };
const calls: Call[] = [];
const forced: { method: string; status: number; headers?: Record<string, string>; body?: object }[] = [];
let inFlight = 0;
let maxInFlight = 0;
let nextTs = 1000;
const server = await serve(0, async (request) => {
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  try {
    const method = new URL(request.url).pathname.replace(/^\/api\//, "");
    const params = Object.fromEntries(new URLSearchParams(await request.text()));
    calls.push({ method, params, auth: request.headers.get("authorization"), at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const force = forced.findIndex((f) => f.method === method);
    if (force >= 0) {
      const [f] = forced.splice(force, 1);
      return Response.json(f!.body ?? {}, { status: f!.status, headers: f!.headers });
    }
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ ok: false, error: "invalid_auth" });
    switch (method) {
      case "conversations.open":
        return params.users === "U0GONE" ? Response.json({ ok: false, error: "user_not_found" }) : Response.json({ ok: true, channel: { id: `D${params.users}` } });
      case "chat.postMessage":
        return params.channel === "C0GONE00" ? Response.json({ ok: false, error: "channel_not_found" }) : Response.json({ ok: true, channel: params.channel, ts: `${nextTs++}.000100` });
      case "chat.update":
        return Response.json({ ok: true, channel: params.channel, ts: params.ts });
      default:
        return Response.json({ ok: false, error: "unknown_method" });
    }
  } finally {
    inFlight--;
  }
});
const baseUrl = `http://localhost:${server.port}/api/`;
/** The account the panel's env names, which is the first admin's. */
const fixed = fixedAccount({ SLACK_OWNER_USER_ID: "U0OWNER", FACTORY_ADMIN_EMAILS: OWNER });
const fresh = () => ({ db, slack: slackClient({ token: TOKEN, baseUrl, minGapMs: 0 }), fixed, panelUrl: "https://panel.test", secrets: [TOKEN, SIGNING] });
let slack = fresh();

const prefix = `SLK${Date.now() % 1_000_000}`;
const project = `${prefix}-project`;
/** A job's project is its repository's, which a trigger keeps. */
const repo = `slack-regress/${prefix}`;
const elsewhere = `${prefix}-elsewhere`;
const person = (name: string) => `${prefix.toLowerCase()}-${name}@example.com`;
const key = (n: string) => `${prefix}-${n}`;
const mine = (call: Call) => (call.params.text ?? "").includes(prefix);
const since = (mark: number, method?: string) => calls.slice(mark).filter((c) => (!method || c.method === method) && (c.method.startsWith("conversations") || mine(c)));
const insert = async (n: string, over: Partial<typeof jobs.$inferInsert>) => {
  const row = linearJob(`${prefix}-${n}`, key(n), { title: `Job ${n}`, url: `https://linear.app/x/issue/${key(n)}`, provider: "claudeAgent", ...over });
  await db.insert(jobs).values(row);
  return row.id!;
};
const setJob = (id: string, set: Partial<typeof jobs.$inferInsert>) => db.update(jobs).set({ updated_at: new Date(), ...set }).where(eq(jobs.id, id as JobRow["id"]));
const rowsFor = (id: string) => db.select().from(slackMessages).where(eq(slackMessages.job_id, id as JobRow["id"]));
const writeConfig = (config: object) =>
  db
    .insert(notificationSettings)
    .values({ id: NOTIFICATIONS_ID, config: notificationConfigSchema.parse(config), updated_at: new Date(), updated_by: OWNER })
    .onConflictDoUpdate({ target: notificationSettings.id, set: { config: notificationConfigSchema.parse(config) } });
const pass = () => notifyPass(slack);
const decision = (over: Partial<MergeDecision>): MergeDecision => ({
  outcome: "handover",
  reasons: ["Bugbot found a high severity issue."],
  autonomy: "auto",
  evaluatedAt: new Date().toISOString(),
  headSha: "h",
  headSeenAt: null,
  stageEventId: null,
  ...over,
});

const created: string[] = [];
const track = async (n: string, over: Partial<typeof jobs.$inferInsert>) => {
  const id = await insert(n, over);
  created.push(id);
  return id;
};

try {
  // --- pure rules
  assert.deepEqual(parseNotificationConfig(null), DEFAULT_NOTIFICATIONS, "no row means direct messages about everything");
  assert.equal(DEFAULT_NOTIFICATIONS.target, "owner");
  assert.ok(Object.values(DEFAULT_NOTIFICATIONS.events).every(Boolean));
  assert.equal(notificationConfigSchema.safeParse({ target: "channel" }).success, false, "a channel target needs a channel id");
  assert.equal(notificationConfigSchema.safeParse({ target: "channel", channelId: "general" }).success, false, "a channel name is not an id");
  assert.equal(notificationConfigSchema.safeParse({ quietHours: { start: "22:00", end: "07:00", timeZone: "Mars/Olympus" } }).success, false);
  assert.deepEqual(
    notificationConfigSchema.parse({ quietHours: { start: "22:00:00", end: "07:30:59", timeZone: "UTC" } }).quietHours,
    { start: "22:00", end: "07:30", timeZone: "UTC" },
    "a time input that sends seconds is accepted and trimmed",
  );
  assert.equal(notificationConfigSchema.safeParse({ quietHours: { start: "22:00:60", end: "07:00", timeZone: "UTC" } }).success, false);

  const quiet = { start: "22:00", end: "07:00", timeZone: "Europe/Berlin" };
  assert.equal(inQuietHours(quiet, new Date("2026-10-27T22:30:00Z")), true, "23:30 in Berlin is quiet");
  assert.equal(inQuietHours(quiet, new Date("2026-10-28T05:59:00Z")), true, "06:59 in Berlin is quiet");
  assert.equal(inQuietHours(quiet, new Date("2026-10-28T06:00:00Z")), false, "07:00 in Berlin is not");
  assert.equal(inQuietHours(quiet, new Date("2026-10-27T12:00:00Z")), false);
  assert.equal(inQuietHours({ start: "09:00", end: "17:00", timeZone: "UTC" }, new Date("2026-10-27T12:00:00Z")), true, "a daytime window");
  assert.equal(inQuietHours({ start: "09:00", end: "09:00", timeZone: "UTC" }, new Date("2026-10-27T09:00:00Z")), false, "start equal to end is never");
  assert.equal(inQuietHours(null, new Date()), false);

  assert.equal(redact(`token ${TOKEN} and xoxp-1234567890-abc and ghp_${"a".repeat(30)}`), "token [redacted] and [redacted] and [redacted]");
  assert.equal(redact("value s3cret-value-here", ["s3cret-value-here"]), "value [redacted]");

  const pureJob = {
    ...linearJob("pure", "PURE-1", { title: "Fix <the> & thing", url: "https://linear.app/x/issue/PURE-1", stage: "waiting", stage_at: new Date(0), question: `Use ${TOKEN} for <db> & co?`, provider: "codex" }),
    attempt: 1,
    pr_url: "https://github.com/o/r/pull/7",
  } as JobRow;
  const [pureEvent] = notifyEvents([pureJob]);
  assert.equal(pureEvent!.id, eventId(pureJob, "question", new Date(0).toISOString()), "a question's id is its job, attempt, kind and stage report");
  assert.equal(notifyEvents([{ ...pureJob, updated_at: new Date() }])[0]!.id, pureEvent!.id, "the id does not move with updated_at");
  const message = renderMessage(pureEvent!, { panelUrl: "https://panel.test", spend: { usd: 1.234, known: true }, secrets: [TOKEN] });
  const json = JSON.stringify(message);
  assert.ok(!json.includes(TOKEN), "a token in a question never reaches Slack");
  assert.equal((message.blocks[0] as { text: { text: string } }).text.text, "❓ PURE-1 · Fix <the> & thing");
  assert.match(json, /\*Question:\* Use \[redacted\] for &lt;db&gt; &amp; co\?/, "mrkdwn text is escaped");
  assert.match(json, /claudeAgent|Codex/);
  assert.match(json, /\$1\.23/);
  const actions = message.blocks.find((b) => b.type === "actions") as { block_id: string; elements: { url?: string; action_id: string }[] };
  assert.equal(actions.block_id, `item:${pureEvent!.id}`, "the actions block names the event, for level 2");
  assert.deepEqual(
    actions.elements.flatMap((e) => (e.url ? [e.url] : [])),
    ["https://panel.test/inbox?job=PURE-1", "https://github.com/o/r/pull/7", "https://linear.app/x/issue/PURE-1"],
    "links to the panel, the PR and the issue",
  );
  assert.deepEqual(
    actions.elements.filter((e) => !e.url).map((e) => e.action_id),
    [SLACK_ACTION_IDS.answer],
    "an open question offers the inbox's Answer; the acting buttons are covered by slack-actions-regressions",
  );
  assert.equal(resolution("question", { ...pureJob, stage: "implementing", answered_at: new Date(1) }), "✅ Answered");
  assert.equal(resolution("failed", { ...pureJob, stage: "queued" }), "🔁 Retried");
  assert.equal(resolution("failed", { ...pureJob, stage: "failed", dismissed_at: new Date(1) }), "Dismissed");
  assert.equal(resolution("handover", { ...pureJob, stage: "failed", dismissed_at: new Date(1) }), "Closed");
  assert.equal(resolution("handover", { ...pureJob, stage: "merged", merge_decision: decision({ merged: { sha: "s", method: "squash", at: "x", base: "main", title: "t", commits: 1, via: "inbox" } }) }), "✅ Merged by the factory");
  const settledStop = { ...requestedStop({ at: new Date(0), by: OWNER, reason: "r", reopen: false }), settledAt: new Date(1).toISOString() };
  assert.equal(resolution("stop_unconfirmed", { ...pureJob, stop: { ...settledStop, state: "unconfirmed" } }), "Resolved", "still waiting on the owner");
  assert.equal(resolution("stop_unconfirmed", { ...pureJob, stop: { ...settledStop, state: "escalated", settledAt: null, retries: 1 } }), "🔁 Retrying stop", "a retried stop is not confirmed yet");
  assert.equal(resolution("stop_unconfirmed", { ...pureJob, stop: { ...settledStop, state: "confirmed", retries: 1 } }), "✅ Stop confirmed");
  assert.equal(resolution("stop_unconfirmed", { ...pureJob, stop: { ...settledStop, state: "unconfirmed" }, dismissed_at: new Date(2) }), "Dismissed");

  // --- what the panel's env says
  assert.deepEqual([slackSetup({}), slackSetup({ SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: " " })], [{ token: false, signing: false }, { token: true, signing: false }]);
  assert.deepEqual(fixed, { email: OWNER, slackId: "U0OWNER" });
  assert.equal(fixedAccount({ FACTORY_ADMIN_EMAILS: OWNER }), null);
  assert.deepEqual(secretValues({ SLACK_BOT_TOKEN: TOKEN, SLACK_SIGNING_SECRET: SIGNING, PATH: "/bin" }), [TOKEN, SIGNING], "the token and signing secret are kept out of messages");
  let mark = calls.length;

  // The branch copies the dev database: post whatever its jobs already have, so only this script's jobs change below.
  await db.delete(notificationSettings);
  for (let i = 0; i < 40; i++) {
    const drained = await pass();
    if (drained.posted === 0 && !drained.deferred) break;
  }

  // --- a new question posts one message
  const a = await track("A", { stage: "waiting", stage_at: new Date(), question: "Postgres or SQLite?" });
  await db.insert(runs).values(usageRun(key("A")));
  mark = calls.length;
  let result = await pass();
  const posts = since(mark, "chat.postMessage");
  assert.equal(posts.length, 1, "one message for the new question");
  assert.equal(posts[0]!.params.channel, "DU0OWNER", "the admin's DM, opened with conversations.open");
  assert.equal(posts[0]!.auth, `Bearer ${TOKEN}`, "the token goes in the header");
  assert.match(posts[0]!.params.text!, new RegExp(`❓ ${key("A")} · Job A: Postgres or SQLite\\?`));
  assert.match(posts[0]!.params.blocks!, /ski043\/factory-demo · Claude Code · \$\d+\.\d\d/, "repo, harness and spend");
  let [row] = await rowsFor(a);
  assert.equal(row!.state, "open");
  assert.equal(row!.channel, "DU0OWNER");
  assert.equal(row!.person, OWNER);
  assert.ok(row!.id.endsWith("|U0OWNER") && posts[0]!.params.blocks!.includes(`item:${row!.id}`), "the message's buttons name its row");
  assert.ok(row!.ts);
  assert.ok(result.posted >= 1);

  // --- no duplicate on a re-tick or a restart
  mark = calls.length;
  await pass();
  slack = fresh();
  await pass();
  assert.equal(since(mark).filter((c) => c.method.startsWith("chat.")).length, 0, "a re-tick and a restart post and edit nothing");

  // --- the question's text changes: the same message is edited
  await setJob(a, { question: "Postgres, SQLite or both?" });
  mark = calls.length;
  await pass();
  assert.deepEqual(
    since(mark).map((c) => [c.method, c.params.ts]),
    [["chat.update", row!.ts]],
    "a changed question edits its message",
  );

  // --- resolved: the same message turns into its resolution
  await setJob(a, { stage: "implementing", stage_at: new Date(), answered_at: new Date(), question: null });
  mark = calls.length;
  await pass();
  const updates = since(mark, "chat.update");
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.params.ts, row!.ts, "the question's own message");
  assert.equal(updates[0]!.params.channel, "DU0OWNER");
  assert.match(updates[0]!.params.text!, /✅ Answered/);
  assert.equal(since(mark, "chat.postMessage").length, 0, "no new message for the answer");
  [row] = await rowsFor(a);
  assert.equal(row!.state, "resolved");
  assert.equal(row!.resolution, "✅ Answered");
  mark = calls.length;
  await pass();
  assert.equal(since(mark).length, 0, "a resolved message is left alone");

  // --- a second question on the same job is a new message
  await setJob(a, { stage: "waiting", stage_at: new Date(Date.now() + 1000), question: "One more thing?" });
  mark = calls.length;
  await pass();
  assert.equal(since(mark, "chat.postMessage").length, 1, "a new question, a new message");
  assert.equal((await rowsFor(a)).length, 2);

  // --- per-event toggles
  await writeConfig({ events: { failures: false } });
  const b = await track("B", { stage: "failed", stage_at: new Date(), stage_summary: "Tests failed." });
  mark = calls.length;
  await pass();
  assert.equal(since(mark, "chat.postMessage").length, 0, "failures are off");
  assert.equal((await rowsFor(b)).length, 0);
  await writeConfig({});
  await pass();
  assert.equal(since(mark, "chat.postMessage").length, 1, "and posted once they are on");
  await db.update(jobs).set({ dismissed_at: new Date(Date.now() + 60_000) }).where(eq(jobs.id, b as JobRow["id"]));
  mark = calls.length;
  await pass();
  assert.match(since(mark, "chat.update")[0]!.params.text!, /Dismissed/, "a dismissed failure says so");

  // --- quiet hours hold back all but the urgent kinds
  const hour = (offset: number) => new Date(Date.now() + offset * 3_600_000).toISOString().slice(11, 16);
  await writeConfig({ quietHours: { start: hour(-1), end: hour(1), timeZone: "UTC" } });
  const c = await track("C", { stage: "waiting", stage_at: new Date(), question: "Night question?" });
  const merged = { sha: "d0d0d0d", method: "squash" as const, at: new Date().toISOString(), base: "main", title: "t", commits: 1, via: "auto" as const };
  const d = await track("D", {
    stage: "merged",
    stage_at: new Date(),
    pr_url: "https://github.com/o/r/pull/9",
    merge_decision: decision({ outcome: "merge", merged, watch: { state: "revert_failed", until: new Date().toISOString(), failed: ["ci"], revertPr: null, reason: "conflict" } }),
  });
  mark = calls.length;
  result = await pass();
  assert.equal((await rowsFor(c)).length, 0, "a question waits out quiet hours");
  assert.ok(result.held >= 1);
  const dRows = await rowsFor(d);
  assert.deepEqual(dRows.map((r) => r.kind), ["revert_failed"], "a failed revert goes out at night; the merge update waits");
  await writeConfig({});
  mark = calls.length;
  await pass();
  assert.equal((await rowsFor(c)).length, 1, "the held question goes out when quiet hours end");
  assert.deepEqual((await rowsFor(d)).map((r) => r.kind).sort(), ["merged", "revert_failed"]);
  const mergedRow = (await rowsFor(d)).find((r) => r.kind === "merged")!;
  assert.equal(mergedRow.state, "resolved", "an update is resolved as it is posted");
  assert.match(since(mark, "chat.postMessage").find((p) => p.params.text!.includes(key("D")))!.params.text!, /✅ .* Merged into main as d0d0d0d/);

  // --- a handover the owner approves turns into a merge
  const e = await track("E", { stage: "pr", stage_at: new Date(), pr_url: "https://github.com/o/r/pull/10", merge_decision: decision({}) });
  await pass();
  const [handover] = await rowsFor(e);
  assert.equal(handover!.kind, "handover");
  await setJob(e, { stage: "merged", stage_at: new Date(), merge_decision: decision({ merged: { ...merged, sha: "e1e1e1e", via: "inbox" } }) });
  mark = calls.length;
  await pass();
  assert.deepEqual(since(mark).map((c) => c.method), ["chat.update"], "an approved merge edits the handover and posts nothing new");
  assert.match(since(mark)[0]!.params.text!, /✅ Merged by the factory/);

  // --- a revert the factory did is an update
  await setJob(d, { merge_decision: decision({ outcome: "merge", merged, watch: { state: "reverted", until: new Date().toISOString(), failed: ["ci"], revertPr: "https://github.com/o/r/pull/11", reason: null } }) });
  mark = calls.length;
  await pass();
  assert.match(since(mark, "chat.postMessage")[0]!.params.text!, /↩️ .*so the factory reverted it/);
  assert.match(since(mark, "chat.update")[0]!.params.text!, /Resolved/, "the failed revert's message resolves");

  // --- an old event is in the panel, not Slack
  const old = new Date(Date.now() - NOTIFY_WINDOW_MS - 60_000);
  const f = await track("F", { stage: "waiting", stage_at: old, question: "Old?" });
  await pass();
  assert.equal((await rowsFor(f)).length, 0);

  // --- a channel target
  await writeConfig({ target: "channel", channelId: "C0FACTORY" });
  const g = await track("G", { stage: "waiting", stage_at: new Date(), question: "Channel?" });
  mark = calls.length;
  await pass();
  assert.deepEqual(since(mark, "chat.postMessage").map((p) => p.params.channel), ["C0FACTORY"], "one message, and none again for what went out as direct messages");
  assert.deepEqual((await rowsFor(g)).map((r) => [r.person, r.id.includes("|")]), [[null, false]]);
  await writeConfig({});
  mark = calls.length;
  await pass();
  assert.equal(since(mark, "chat.postMessage").length, 0, "nor the other way round");
  await setJob(g, { question: "Which channel?" });
  await pass();
  assert.deepEqual(since(mark).map((p) => [p.method, p.params.channel]), [["chat.update", "C0FACTORY"]], "the channel's message is still kept up");

  // --- a channel Slack refuses stops the pass's posts, and the event is tried again later
  await writeConfig({ target: "channel", channelId: "C0GONE00" });
  const h = await track("H", { stage: "waiting", stage_at: new Date(), question: "Gone?" });
  await track("H2", { stage: "waiting", stage_at: new Date(), question: "Gone too?" });
  mark = calls.length;
  result = await pass();
  assert.equal(since(mark, "chat.postMessage").length, 1, "one refused post ends the pass's posting");
  assert.match(result.errors!.join("\n"), /channel_not_found/);
  assert.equal((await rowsFor(h)).length, 0, "a failed post leaves no row behind");
  await writeConfig({ target: "off" });
  mark = calls.length;
  result = await pass();
  assert.equal(since(mark, "chat.postMessage").length, 0, "off posts nothing");
  assert.equal(result.errors, undefined, "and is not an error");
  await writeConfig({});
  await pass();

  // --- Retry-After: a short one is waited out, one call at a time
  const i = await track("I", { stage: "waiting", stage_at: new Date(), question: "Rate limited?" });
  forced.push({ method: "chat.postMessage", status: 429, headers: { "retry-after": "1" } });
  maxInFlight = 0;
  mark = calls.length;
  const started = Date.now();
  await pass();
  const tries = calls.slice(mark).filter((c) => c.method === "chat.postMessage");
  assert.equal(tries.length, 2, "the 429 and its retry");
  assert.ok(tries[1]!.at - tries[0]!.at >= 950, "the retry waited for Retry-After");
  assert.ok(Date.now() - started >= 950);
  assert.equal(maxInFlight, 1, "one call at a time");
  assert.equal((await rowsFor(i))[0]!.state, "open");

  // --- a long one pauses the client, and the event waits for a later pass
  const j = await track("J", { stage: "waiting", stage_at: new Date(), question: "Paused?" });
  forced.push({ method: "chat.postMessage", status: 429, headers: { "retry-after": "120" } });
  mark = calls.length;
  result = await pass();
  assert.ok(result.rateLimitedUntil && Date.parse(result.rateLimitedUntil) > Date.now() + 100_000, "the pass stops and says until when");
  assert.equal((await rowsFor(j)).length, 0, "no row is left posting");
  mark = calls.length;
  await pass();
  assert.equal(calls.length, mark, "while paused nothing reaches Slack");
  slack = fresh();
  await pass();
  assert.equal((await rowsFor(j))[0]!.state, "open", "posted once the pause is over");

  // --- one pass at a time, a gap between them, and Slack's pause kept for every instance of the panel
  const until = async () => (await db.select().from(slackPasses))[0]!.busy_until.getTime();
  await db.delete(slackPasses);
  const both = await Promise.all([notifySlack(slack), notifySlack(fresh())]);
  assert.equal(both.filter((r) => r === "not now").length, 1, "two heartbeats at once are one pass");
  assert.equal(await notifySlack(slack), "not now", "nor does one follow at once");
  assert.ok((await until()) - Date.now() < 30_000);
  await db.delete(slackPasses);
  await track("J2", { stage: "waiting", stage_at: new Date(), question: "Paused for all?" });
  forced.push({ method: "chat.postMessage", status: 429, headers: { "retry-after": "120" } });
  await notifySlack(slack);
  assert.ok((await until()) > Date.now() + 100_000, "every pass waits out Retry-After");
  assert.equal(await notifySlack(fresh()), "not now");
  slack = fresh();
  await db.update(slackPasses).set({ busy_until: new Date(Date.now() - 1) });
  mark = calls.length;
  assert.notEqual(await notifySlack(slack), "not now", "a lease that ran out is taken over");
  assert.equal(since(mark, "chat.postMessage").length, 1);

  // --- a token Slack refuses ends the pass
  await track("J3", { stage: "waiting", stage_at: new Date(), question: "Revoked?" });
  await track("J4", { stage: "waiting", stage_at: new Date(), question: "Revoked too?" });
  forced.push({ method: "conversations.open", status: 200, body: { ok: false, error: "token_revoked" } });
  mark = calls.length;
  result = await pass();
  assert.equal(calls.length, mark + 1);
  assert.match(result.errors!.join("\n"), /token_revoked/);
  await pass();

  // --- a row a dead pass left posting is posted again
  const k = await track("K", { stage: "waiting", stage_at: new Date(), question: "Crashed?" });
  const kEvent = notifyEvents([(await db.select().from(jobs).where(eq(jobs.id, k as JobRow["id"])))[0]!])[0]!;
  const stale = new Date(Date.now() - POSTING_STALE_MS - 1000);
  await db.insert(slackMessages).values({ id: messageId(kEvent.id, "U0OWNER"), person: OWNER, job_id: kEvent.job.id, kind: kEvent.kind, state: "posting", created_at: stale, updated_at: stale });
  await pass();
  assert.equal((await rowsFor(k))[0]!.state, "open");

  // --- a save that fails after Slack took the post keeps the row, so the event is never posted twice
  const realUpdate = db.update.bind(db);
  let failSaves = 0;
  db.update = ((table: Parameters<typeof db.update>[0]) => {
    const builder = realUpdate(table);
    if (table !== slackMessages) return builder;
    const set = builder.set.bind(builder);
    builder.set = ((values: Record<string, unknown>) => {
      if (failSaves > 0 && "ts" in values) {
        failSaves--;
        throw new Error("connection reset");
      }
      return set(values as never);
    }) as typeof builder.set;
    return builder;
  }) as typeof db.update;
  try {
    const m = await track("M", { stage: "waiting", stage_at: new Date(), question: "Saved once?" });
    failSaves = 1;
    mark = calls.length;
    result = await pass();
    assert.equal(failSaves, 0, "the first save failed");
    assert.equal(since(mark, "chat.postMessage").length, 1);
    assert.equal(result.errors, undefined, "the retry saved it");
    assert.equal((await rowsFor(m))[0]!.state, "open");

    const n = await track("N", { stage: "waiting", stage_at: new Date(), question: "Never saved?" });
    failSaves = 3;
    mark = calls.length;
    result = await pass();
    assert.equal(since(mark, "chat.postMessage").length, 1);
    assert.match(result.errors!.join("\n"), /save .*connection reset/);
    assert.equal((await rowsFor(n))[0]!.state, "posting", "the row stays rather than being deleted for a repost");
    mark = calls.length;
    await pass();
    assert.equal(since(mark, "chat.postMessage").length, 0, "a later pass does not post it again");
  } finally {
    db.update = realUpdate;
  }

  // --- secrets never reach Slack
  await track("L", { title: `Leak ${TOKEN}`, stage: "failed", stage_at: new Date(), stage_summary: `Failed with SLACK_SIGNING_SECRET=${SIGNING} and xoxb-another-leaked-token-999` });
  await pass();
  for (const call of calls) {
    const body = JSON.stringify(call.params);
    assert.ok(!body.includes(TOKEN) && !body.includes(SIGNING) && !body.includes("xoxb-another"), `${call.method} carries no secret`);
  }

  // --- connecting an account: a code from the panel, typed in Slack
  const [ANN, BEN, LEAD, LEAD2, VIEWER, OUTSIDER] = ["ann", "ben", "lead", "lead2", "viewer", "outsider"].map(person) as [string, string, string, string, string, string];
  await db.insert(projects).values([project, elsewhere].map((id) => ({ id, name: id, updated_by: OWNER })));
  const membership = (project_id: string, email: string, role: "owner" | "member" | "viewer", can_merge = false) => ({ project_id, email, role, can_merge, updated_by: OWNER });
  await db.insert(projectMembers).values([
    membership(project, ANN, "member"),
    membership(project, BEN, "member", true),
    membership(project, LEAD, "owner"),
    membership(project, LEAD2, "owner"),
    membership(project, VIEWER, "viewer"),
    membership(elsewhere, OUTSIDER, "owner"),
  ]);
  await db.insert(repoSettings).values({ repo, project_id: project, updated_at: new Date(), updated_by: OWNER });
  const as = (email: string) => async (): Promise<SessionUser | null> => withAccess(db, { email, emailVerified: true });
  const accountOf = (email: string) => ({ db, user: as(email), fixed });
  const connect = async (email: string, slackId: string, name: string | null = null) => {
    const started = await startConnecting(accountOf(email));
    assert.ok(started.ok);
    return finishConnecting({ db }, slackId, name, connectText(started.command.replace("/factory ", ""))!);
  };
  assert.deepEqual([connectText("connect"), connectText(" Connect bcdf-ghjk "), connectText("connect bcdfghjk")], ["", "bcdf-ghjk", "bcdfghjk"]);
  assert.deepEqual([connectText("connect the login page"), connectText("connect database"), connectText("fix connect")], [null, null, null], "a job that starts with the word is still a job");
  assert.equal((await startConnecting(accountOf(VIEWER))).ok, false, "someone who only views has nothing to do in Slack");
  assert.equal((await startConnecting({ ...accountOf(ANN), user: async () => null })).ok, false);
  const first = await startConnecting(accountOf(ANN));
  const second = await startConnecting(accountOf(ANN));
  assert.ok(first.ok && second.ok);
  const codeIn = (command: string) => connectText(command.replace("/factory ", ""))!;
  assert.match(await finishConnecting({ db }, "U0ANN", "ann", codeIn(first.command)), /isn't valid/, "a newer code replaces the older one");
  assert.equal(await mySlack(accountOf(ANN)), null);
  const late = { db, now: () => new Date(Date.now() + SLACK_CODE_TTL_MS + 1000) };
  assert.match(await finishConnecting(late, "U0ANN", "ann", codeIn(second.command)), /isn't valid/, "ten minutes later it is too late");
  assert.match(await finishConnecting({ db }, "U0ANN", "ann", codeIn(second.command).toLowerCase()), new RegExp(`Connected to ${ANN}`));
  assert.match(await finishConnecting({ db }, "U0THIEF", "x", codeIn(second.command)), /isn't valid/, "a code works once");
  assert.deepEqual(await mySlack(accountOf(ANN)), { slackId: "U0ANN", name: "ann", fixed: false });
  assert.ok(!JSON.stringify(await db.select().from(slackCodes)).includes(codeIn(second.command)), "only a code's hash is kept");
  await connect(BEN, "U0ANN");
  assert.equal(await mySlack(accountOf(ANN)), null, "an account is one person's: whoever proved it last");
  assert.equal((await personOfSlack(db, "U0ANN", fixed))!.email, BEN);
  await connect(BEN, "U0BEN");
  assert.equal(await personOfSlack(db, "U0ANN", fixed), null, "and a person has one account");
  await connect(ANN, "U0ANN", "ann");
  assert.equal((await personOfSlack(db, "U0OWNER", fixed))!.email, OWNER, "the account the env names is the first admin's");
  assert.deepEqual(await mySlack(accountOf(OWNER)), { slackId: "U0OWNER", name: null, fixed: true });

  // --- who hears about a job
  await writeConfig({});
  /** Who has an open message about the job after a pass. */
  const told = async (id: string) => (await rowsFor(id)).filter((r) => r.state === "open").map((r) => r.person!.split("-").pop()!.split("@")[0]).sort();
  const review = { stage: "pr" as const, stage_at: new Date(), pr_url: "https://github.com/o/r/pull/20", merge_decision: decision({}), repo };
  const ask = { stage: "waiting" as const, stage_at: new Date(), question: "Whose?", repo };
  await connect(OUTSIDER, "U0OUT");
  const p1 = await track("P1", { ...ask });
  mark = calls.length;
  await pass();
  assert.deepEqual(await told(p1), ["owner"], "nobody has it and no owner of the project connected: the admins");
  await connect(LEAD, "U0LEAD");
  await connect(LEAD2, "U0LEAD2");
  const p2 = await track("P2", { ...ask });
  const p3 = await track("P3", { ...ask, person: ANN, created_by: LEAD });
  const p4 = await track("P4", { ...review, person: ANN });
  const p5 = await track("P5", { ...review, person: BEN });
  const p6 = await track("P6", { ...ask, person: person("nobody") });
  mark = calls.length;
  await pass();
  assert.deepEqual(await told(p2), ["lead", "lead2"], "nobody has it: every owner of its project, and no longer the admins");
  assert.deepEqual(await told(p1), ["lead", "lead2"], "one waiting already moves to them too");
  assert.match(since(mark, "chat.update").find((u) => u.params.channel === "DU0OWNER")!.params.text!, new RegExp(`^${key("P1")} is no longer waiting on you`));
  assert.deepEqual(await told(p3), ["ann"], "someone's job is theirs alone, whoever filed it");
  assert.deepEqual(await told(p4), ["ann", "lead", "lead2"], "a review its holder can't merge goes to who can as well");
  assert.deepEqual(await told(p5), ["ben"], "one they can merge is theirs alone");
  assert.deepEqual(await told(p6), ["lead", "lead2"], "a job of someone who left the project is nobody's");
  const offers = (id: string, channel: string) => {
    const sent = calls.findLast((call) => call.params.channel === channel && (call.params.text ?? "").includes(id))!;
    return sent.params.blocks!.includes(`"${SLACK_ACTION_IDS.approve}"`);
  };
  assert.deepEqual([offers(key("P4"), "DU0ANN"), offers(key("P4"), "DU0LEAD"), offers(key("P5"), "DU0BEN")], [false, true, true], "Approve is offered to who may merge");
  assert.equal(calls.filter((call) => call.params.channel === "DU0OUT").length, 0, "an owner of another project hears nothing of it");
  mark = calls.length;
  await pass();
  assert.equal(since(mark).length, 0, "and another pass changes nothing");

  // --- a holder without Slack: nobody else is told in their place
  const p7 = await track("P7", { ...ask, person: BEN });
  assert.ok((await disconnectSlack(accountOf(BEN))).ok);
  await pass();
  assert.deepEqual([await told(p7), await told(p5)], [[], []], "nor do they keep messages after disconnecting");
  await connect(BEN, "U0BEN2");
  await pass();
  assert.deepEqual((await rowsFor(p7)).map((r) => r.channel), ["DU0BEN2"], "a new account gets what waits on them");

  // --- the job changes hands
  await setJob(p3, { person: BEN });
  mark = calls.length;
  await pass();
  assert.deepEqual(await told(p3), ["ben"]);
  const gone = since(mark, "chat.update").find((u) => u.params.channel === "DU0ANN" && u.params.text!.includes(key("P3")))!;
  assert.ok(!/Job P3|Whose/.test(JSON.stringify(gone.params)), "whoever had it is told nothing more about it");
  await setJob(p3, { person: ANN });
  await pass();
  assert.deepEqual(await told(p3), ["ann"], "and gets it back in the same message");
  assert.equal((await rowsFor(p3)).length, 2);

  // --- someone taken off the project, and a merge right given
  await db.update(projectMembers).set({ can_merge: true }).where(and(eq(projectMembers.project_id, project), eq(projectMembers.email, ANN)));
  await pass();
  assert.ok(offers(key("P4"), "DU0ANN"), "the button comes with the right");
  assert.deepEqual(await told(p4), ["ann"]);
  await db.delete(projectMembers).where(eq(projectMembers.email, ANN));
  mark = calls.length;
  await pass();
  assert.deepEqual([await told(p3), await told(p4)], [["lead", "lead2"], ["lead", "lead2"]]);
  assert.ok(since(mark).filter((call) => call.params.channel === "DU0ANN").every((call) => /no longer waiting on you/.test(call.params.text!)));
  assert.ok(!(await slackPeople(db, fixed)).some((p) => p.user.email === ANN), "their account does nothing any more");

  // --- answered: every message about it says so
  await setJob(p2, { stage: "implementing", stage_at: new Date(), answered_at: new Date(), question: null });
  mark = calls.length;
  await pass();
  assert.deepEqual(since(mark, "chat.update").map((u) => [u.params.channel, /✅ Answered/.test(u.params.text!)]).sort(), [["DU0LEAD", true], ["DU0LEAD2", true]]);

  // --- an account Slack refuses holds up nobody else's, and a message that is gone is let go
  await db.update(slackAccounts).set({ slack_user_id: "U0GONE" }).where(eq(slackAccounts.email, LEAD));
  const p8 = await track("P8", { ...ask });
  mark = calls.length;
  result = await pass();
  assert.deepEqual(await told(p8), ["lead2"]);
  assert.equal(calls.slice(mark).filter((call) => call.method === "conversations.open" && call.params.users === "U0GONE").length, 1, "tried once a pass");
  assert.match(result.errors!.join("\n"), /user_not_found/);
  await setJob(p8, { question: "Still?" });
  forced.push({ method: "chat.update", status: 200, body: { ok: false, error: "message_not_found" } });
  await pass();
  mark = calls.length;
  await pass();
  assert.equal(since(mark, "chat.update").length, 0, "an edit that can never work isn't tried for ever");

  // --- the test message
  const user = as(OWNER);
  const deps = { db, user };
  const test = (email: string, where: "me" | "everyone", api: typeof slack.slack | null = slack.slack) => sendTest({ ...accountOf(email), slack: api, secrets: [TOKEN] }, where);
  assert.equal((await test(BEN, "everyone")).ok, false, "only an admin tests where the factory's messages go");
  assert.equal((await test(VIEWER, "me")).ok, false);
  assert.match((await test(OWNER, "everyone", null)).message, /no SLACK_BOT_TOKEN/);
  assert.match((await test(OUTSIDER, "me")).message, /Sent to your Slack messages/);
  assert.equal(calls.at(-1)!.params.channel, "DU0OUT");
  assert.ok((await disconnectSlack(accountOf(OUTSIDER))).ok);
  assert.match((await test(OUTSIDER, "me")).message, /Connect your own Slack account first/);
  assert.ok((await test(OWNER, "everyone")).ok);
  assert.match(calls.at(-1)!.params.text!, /Test from the ProjectHub factory, sent by owner@example.com/);
  await writeConfig({ target: "channel", channelId: "C0FACTORY" });
  assert.deepEqual(await test(OWNER, "everyone"), { ok: true, message: "Sent to channel C0FACTORY." });
  await writeConfig({ target: "channel", channelId: "C0GONE00" });
  assert.match((await test(OWNER, "everyone")).message, /channel_not_found/, "Slack's refusal is said");

  // --- saving the settings: only the channel id's shape is checked, without asking Slack
  assert.equal((await saveNotifications({ ...deps, user: async () => null }, {})).ok, false, "owner only");
  mark = calls.length;
  assert.equal((await saveNotifications(deps, { target: "channel", channelId: "general" })).ok, false, "a channel name is refused");
  assert.deepEqual(await saveNotifications(deps, { target: "channel", channelId: "C0FACTORY", events: { merges: false } }), { ok: true });
  assert.equal(calls.length, mark, "saving never calls Slack");
  const saved = await db.select().from(notificationSettings);
  assert.equal(saved[0]!.config.channelId, "C0FACTORY");
  assert.equal(saved[0]!.config.events.merges, false);
  assert.equal(saved[0]!.updated_by, OWNER);
  assert.equal((await saveNotifications(deps, { quietHours: { start: "25:00", end: "07:00", timeZone: "UTC" } })).ok, false);

  console.log("slack regressions passed");
} finally {
  if (created.length > 0) {
    await db.delete(slackMessages).where(inArray(slackMessages.job_id, created as JobRow["id"][]));
    await db.delete(jobs).where(inArray(jobs.id, created as JobRow["id"][]));
  }
  await db.delete(runs).where(like(runs.job_key, `${prefix}-%`));
  const mails = `${prefix.toLowerCase()}-%`;
  await db.delete(slackAccounts).where(like(slackAccounts.email, mails));
  await db.delete(slackCodes).where(like(slackCodes.email, mails));
  await db.delete(slackPasses);
  await db.delete(repoSettings).where(eq(repoSettings.repo, repo));
  await db.delete(projects).where(inArray(projects.id, [project, elsewhere]));
  await db.delete(notificationSettings);
  await server.close();
}
process.exit(0);
