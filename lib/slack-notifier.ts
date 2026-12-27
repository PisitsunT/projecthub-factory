import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray, lt, lte, or } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "@/db/schema";
import { jobs, slackMessages, slackPasses, type JobRow, type SlackMessageRow } from "@/db/schema";
import { can, canIn, type SessionUser } from "@/lib/auth/owner";
import { attemptBranch } from "@/lib/factory";
import { readAccess } from "@/lib/members";
import { inQuietHours, parseNotificationConfig, readNotifications } from "@/lib/notifications";
import { inScope, scopeOf } from "@/lib/scope";
import { eventOfMessage, messageId, NOTIFY_WINDOW_MS, notifyEvents, renderGone, renderMessage, resolution, TOGGLE_OF, URGENT, type MessageFacts, type NotifyEvent, type NotifyKind, type SlackMessage } from "@/lib/slack";
import { slackPeople, type FixedAccount, type SlackPerson } from "@/lib/slack-accounts";
import { SlackApiError, SlackRateLimited, type SlackClient } from "@/lib/slack-api";
import { branchCosts } from "@/lib/spend";

// The Slack notifier. It runs in the panel, which alone reads everyone's jobs and holds the bot's
// token, after a runner's heartbeat (app/api/runner/[op]). Each pass compares the events
// (lib/slack.ts) with the slack_messages rows: it resolves the messages whose event went away, edits
// the ones whose event changed and posts the new ones, each to whom it waits on. Every message is
// keyed by its event and person, so another pass never posts one twice.

/** Most Slack calls one pass makes; the rest wait for the next. */
export const MAX_CALLS_PER_PASS = 25;
/** No call starts after this, so a pass ends within the route's 60 seconds, a slow last call included. */
const PASS_MS = 30_000;
/** How long a pass holds the others off; one that died ends by then. */
const LEASE_MS = 65_000;
/** Passes are at least this far apart, however many machines report. */
const GAP_MS = 20_000;
/** A row still posting after this belongs to a pass that died mid-post; the event is posted again. */
export const POSTING_STALE_MS = 5 * 60_000;
/** Tries at recording a posted message's channel and ts before the row is left posting. */
const SAVE_ATTEMPTS = 3;

/** Slack refuses everything with these, whoever it is for. */
const TOKEN_ERRORS = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "missing_scope", "team_access_not_granted"]);
/** The message can never be edited, so there is no point in trying at every pass. */
const LOST_ERRORS = new Set(["message_not_found", "channel_not_found", "cant_update_message", "edit_window_closed", "is_archived", "is_inactive"]);

type Db = NodePgDatabase<typeof schema>;
export type NotifierDeps = {
  db: Db;
  slack: Pick<SlackClient, "openDm" | "postMessage" | "update">;
  fixed: FixedAccount;
  panelUrl: string;
  secrets: readonly string[];
};

const LEASE_ID = "factory";

/** Whether this pass may run; it then holds the others off until `endPass`. */
async function beginPass(db: Db, now: Date): Promise<boolean> {
  const busy = { busy_until: new Date(now.getTime() + LEASE_MS) };
  const mine = await db
    .insert(slackPasses)
    .values({ id: LEASE_ID, ...busy })
    .onConflictDoUpdate({ target: slackPasses.id, set: busy, setWhere: lte(slackPasses.busy_until, now) })
    .returning({ id: slackPasses.id });
  return mine.length > 0;
}
const endPass = (db: Db, until: Date) => db.update(slackPasses).set({ busy_until: until }).where(eq(slackPasses.id, LEASE_ID));

/** Runs a pass unless one runs, one just ran or Slack asked for a pause. */
export async function notifySlack(deps: NotifierDeps): Promise<NotifyResult | "not now"> {
  if (!(await beginPass(deps.db, new Date()))) return "not now";
  let next: string | undefined;
  try {
    const result = await notifyPass(deps);
    next = result.rateLimitedUntil;
    return result;
  } finally {
    await endPass(deps.db, next ? new Date(next) : new Date(Date.now() + GAP_MS));
  }
}

/**
 * Who hears about an event. Someone's job is theirs alone, but a review they can't merge also goes
 * to who can. A job nobody has goes to its project's owners, and to the admins when no owner
 * connected Slack. `holder` is who has the job, connected or not, and null once they can't work in
 * its project, which makes it nobody's.
 */
export function recipientsOf({ kind, job }: { kind: NotifyKind; job: Pick<JobRow, "person" | "created_by" | "project"> }, people: readonly SlackPerson[], holder: SessionUser | null): SlackPerson[] {
  const seen = people.filter((p) => inScope(scopeOf(p.user), job));
  const works = holder && canIn(holder, "work", job.project) ? holder : null;
  const theirs = works ? seen.filter((p) => p.user.email === works.email) : [];
  if (works && (kind !== "handover" || canIn(works, "merge", job.project))) return theirs;
  const owners = seen.filter((p) => p.user.access?.projects.some((mine) => mine.id === job.project && mine.role === "owner"));
  const leads = owners.length > 0 ? owners : seen.filter((p) => can(p.user, "admin"));
  return [...theirs, ...leads.filter((p) => !theirs.includes(p))];
}

const fingerprint = (message: SlackMessage) => createHash("sha256").update(JSON.stringify(message)).digest("hex").slice(0, 32);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type NotifyResult = { posted: number; updated: number; resolved: number; held: number; errors?: string[]; rateLimitedUntil?: string; deferred?: true };

/** The token is refused, so nothing else of the pass would work either. */
class TokenRefused extends Error {}

export async function notifyPass({ db, slack, fixed, panelUrl, secrets }: NotifierDeps, now = new Date()): Promise<NotifyResult> {
  const started = Date.now();
  const config = parseNotificationConfig((await readNotifications(db))?.config);
  await db.delete(slackMessages).where(and(eq(slackMessages.state, "posting"), lt(slackMessages.created_at, new Date(now.getTime() - POSTING_STALE_MS))));

  // Recent jobs for new events, and every job with an open message, however old, to see if it resolved.
  const waiting = await db.selectDistinct({ id: slackMessages.job_id }).from(slackMessages).where(eq(slackMessages.state, "open"));
  const cutoff = new Date(now.getTime() - 2 * NOTIFY_WINDOW_MS);
  const loaded = await db
    .select()
    .from(jobs)
    .where(or(gt(jobs.updated_at, cutoff), gt(jobs.stage_at, cutoff), waiting.length > 0 ? inArray(jobs.id, waiting.map((w) => w.id)) : undefined))
    .orderBy(desc(jobs.updated_at));
  const events = notifyEvents(loaded);
  const eventOf = new Map(events.map((e) => [e.id, e]));
  const jobOf = new Map(loaded.map((j) => [j.id, j]));
  const about = [...new Set(events.map((e) => e.job.id))];
  const rows = await db.select().from(slackMessages).where(or(eq(slackMessages.state, "open"), about.length > 0 ? inArray(slackMessages.job_id, about) : undefined));

  const people = await slackPeople(db, fixed);
  const holders = [...new Set(events.flatMap((e) => e.job.person ?? []))];
  const access = await readAccess(db, holders);
  const toWhom = new Map(
    events.map((e) => [e.id, recipientsOf(e, people, e.job.person ? { email: e.job.person, emailVerified: true, access: access.get(e.job.person) } : null)]),
  );

  const branchOf = (job: Pick<JobRow, "key" | "attempt">) => attemptBranch(job.key, job.attempt);
  const costs = await branchCosts(db, [...new Set([...events.map((e) => e.job), ...rows.flatMap((r) => jobOf.get(r.job_id) ?? [])].map(branchOf))]);
  const facts = (job: JobRow, reader?: SlackPerson): MessageFacts => ({
    panelUrl,
    spend: costs[branchOf(job)] ?? null,
    secrets,
    ...(reader && { canMerge: canIn(reader.user, "merge", job.project) }),
  });
  /** Whose direct message a row is, while they still have that Slack account; undefined for a channel's too. */
  const readerOf = (row: SlackMessageRow) => people.find((p) => p.user.email === row.person && row.id === messageId(eventOfMessage(row.id), p.slackId));

  const result = { posted: 0, updated: 0, resolved: 0, held: 0 };
  const errors: string[] = [];
  let calls = 0;
  const budget = () => calls < MAX_CALLS_PER_PASS && Date.now() - started < PASS_MS;
  const save = (id: string, set: Partial<SlackMessageRow>) => db.update(slackMessages).set({ ...set, updated_at: now }).where(eq(slackMessages.id, id));
  const failed = (what: string, error: unknown) => {
    if (error instanceof SlackRateLimited) throw error;
    errors.push(`${what}: ${errorText(error)}`);
    if (error instanceof SlackApiError && TOKEN_ERRORS.has(error.code)) throw new TokenRefused();
  };
  /** Edits a message already posted; false when that failed and is worth another try. */
  const edit = async (row: SlackMessageRow, message: SlackMessage) => {
    if (!row.channel || !row.ts) return true;
    try {
      calls++;
      await slack.update(row.channel, row.ts, message);
      return true;
    } catch (error) {
      failed(`edit ${row.id}`, error);
      return error instanceof SlackApiError && LOST_ERRORS.has(error.code);
    }
  };

  try {
    // Resolutions first: a stale "needs you" is worse than a late new one.
    for (const row of rows) {
      if (!budget()) break;
      if (row.state !== "open") continue;
      const event = eventOf.get(eventOfMessage(row.id));
      const reader = readerOf(row);
      const open = event?.open ?? false;
      if (open && (!row.person || (reader && toWhom.get(event!.id)!.includes(reader)))) continue;
      const job = jobOf.get(row.job_id);
      // Someone who no longer sees the job learns nothing new of it.
      const gone = open || (row.person !== null && !(reader && job && inScope(scopeOf(reader.user), job)));
      const text = gone ? "No longer theirs" : resolution(row.kind, job);
      const message = !job ? null : gone ? renderGone(job.key) : renderMessage({ id: row.id, kind: row.kind, job, reason: "" }, facts(job, reader), text);
      if (message && !(await edit(row, message))) continue;
      await save(row.id, { state: "resolved", resolution: text, resolved_at: now, ...(message && { fingerprint: fingerprint(message) }) });
      result.resolved++;
    }

    // Open events whose message changed, or came back after it was resolved (a merge GitHub refused, a job given back).
    for (const row of rows) {
      if (!budget()) break;
      const event = eventOf.get(eventOfMessage(row.id));
      const reader = readerOf(row);
      if (!event?.open || row.state === "posting" || !row.channel || !row.ts) continue;
      if (row.person && !(reader && toWhom.get(event.id)!.includes(reader))) continue;
      const message = renderMessage({ ...event, id: row.id }, facts(event.job, reader));
      const print = fingerprint(message);
      if (row.state === "open" && row.fingerprint === print) continue;
      if (!(await edit(row, message))) continue;
      await save(row.id, { state: "open", fingerprint: print, resolution: null, resolved_at: null });
      result.updated++;
    }

    const quiet = inQuietHours(config.quietHours, now);
    const sent = new Map(rows.map((r) => [r.id, r]));
    // An event stays where it was first posted, so a changed setting posts nothing a second time.
    const inChannel = new Set(rows.flatMap((r) => (r.person ? [] : [eventOfMessage(r.id)])));
    const inPrivate = new Set(rows.flatMap((r) => (r.person ? [eventOfMessage(r.id)] : [])));
    const channelOf = new Map<string, string>();
    const refused = new Set<string>();

    /** False when the pass has no room left. */
    const post = async (event: NotifyEvent<JobRow>, reader: SlackPerson | undefined): Promise<boolean> => {
      const id = messageId(event.id, reader?.slackId ?? null);
      const place = reader?.slackId ?? config.channelId!;
      if (sent.has(id) || refused.has(place)) return true;
      if (!budget()) return false;
      const message = renderMessage({ ...event, id }, facts(event.job, reader));
      const claimed = await db
        .insert(slackMessages)
        .values({ id, person: reader?.user.email ?? null, job_id: event.job.id, kind: event.kind, state: "posting", created_at: now, updated_at: now })
        .onConflictDoNothing()
        .returning({ id: slackMessages.id });
      if (claimed.length === 0) return true;
      let posted: { channel: string; ts: string };
      try {
        let channel = reader ? channelOf.get(place) : place;
        if (!channel) {
          calls++;
          channel = await slack.openDm(place);
          channelOf.set(place, channel);
        }
        calls++;
        posted = await slack.postMessage(channel, message);
      } catch (error) {
        await db.delete(slackMessages).where(and(eq(slackMessages.id, id), eq(slackMessages.state, "posting")));
        failed(`post ${id}`, error);
        // One account or channel Slack refuses fails every post the same way, and holds up nobody else's.
        if (error instanceof SlackApiError) refused.add(place);
        return true;
      }
      result.posted++;
      const saved = {
        state: event.open ? ("open" as const) : ("resolved" as const),
        channel: posted.channel,
        ts: posted.ts,
        fingerprint: fingerprint(message),
        resolution: event.open ? null : resolution(event.kind, event.job),
        resolved_at: event.open ? null : now,
      };
      // The message is in Slack, so the row stays. If every try fails it is left posting, and the
      // stale-posting cleanup posts it again after POSTING_STALE_MS: a rare duplicate, never a loss.
      for (let attempt = 1; ; attempt++) {
        try {
          await save(id, saved);
          break;
        } catch (error) {
          if (attempt < SAVE_ATTEMPTS) continue;
          errors.push(`save ${id}: ${errorText(error)}`);
          break;
        }
      }
      return true;
    };

    posting: for (const event of events) {
      if (config.target === "off") break;
      if (!config.events[TOGGLE_OF[event.kind]] || now.getTime() - event.at.getTime() > NOTIFY_WINDOW_MS) continue;
      if ((config.target === "channel" ? inPrivate : inChannel).has(event.id)) continue;
      const readers = config.target === "channel" ? [undefined] : toWhom.get(event.id)!;
      if (quiet && !URGENT[event.kind]) {
        result.held += readers.filter((r) => !sent.has(messageId(event.id, r?.slackId ?? null))).length;
        continue;
      }
      for (const reader of readers) if (!(await post(event, reader))) break posting;
    }
  } catch (error) {
    if (error instanceof SlackRateLimited) return { ...result, ...(errors.length > 0 && { errors }), rateLimitedUntil: new Date(error.until).toISOString() };
    if (!(error instanceof TokenRefused)) throw error;
  }
  return { ...result, ...(errors.length > 0 && { errors }), ...(!budget() && { deferred: true as const }) };
}
