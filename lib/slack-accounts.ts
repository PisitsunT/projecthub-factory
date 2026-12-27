import { randomInt } from "node:crypto";
import { and, eq, gt, ne } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "@/db/schema";
import { slackAccounts, slackCodes } from "@/db/schema";
import { adminEmails, can, type SessionUser } from "@/lib/auth/owner";
import { REFUSED } from "@/lib/auth/roles";
import { CODE_LETTERS, hashOf, readCode } from "@/lib/machine-key";
import { readAccess } from "@/lib/members";
import { parseNotificationConfig, readNotifications, SLACK_CODE_TTL_MS } from "@/lib/notifications";
import { redact, renderTest, SLACK_COMMAND } from "@/lib/slack";
import type { SlackClient } from "@/lib/slack-api";

// Which Slack account is whose. Someone signed in to the panel gets a code in Settings and types it
// after `/factory connect` in Slack, so both sides are proven: the session says who they are, and
// Slack's signature says which account typed it. A row says only that; what the person may do is
// read from their membership each time, so someone taken off the team can do nothing from Slack.

type Db = NodePgDatabase<typeof schema>;

/** What the panel is deployed with: `token` sends messages, `signing` lets Slack's commands and buttons in. */
export type SlackSetup = { token: boolean; signing: boolean };
export const slackSetup = (env: Record<string, string | undefined> = process.env): SlackSetup => ({
  token: Boolean(env.SLACK_BOT_TOKEN?.trim()),
  signing: Boolean(env.SLACK_SIGNING_SECRET?.trim()),
});

/** Someone with a Slack account, and what they may do in the panel now. */
export type SlackPerson = { user: SessionUser; slackId: string };

/** The account set where the panel is deployed: it is the first configured admin's until they connect one, or someone else connects it. */
export type FixedAccount = { email: string; slackId: string } | null;
export function fixedAccount(env: Record<string, string | undefined> = process.env): FixedAccount {
  const slackId = env.SLACK_OWNER_USER_ID?.trim();
  const [email] = adminEmails(env.FACTORY_ADMIN_EMAILS || env.FACTORY_OWNER_EMAILS);
  return slackId && email ? { email, slackId } : null;
}

async function accounts(db: Pick<Db, "select">, fixed: FixedAccount) {
  const rows = (await db.select().from(slackAccounts)).map((r) => ({ email: r.email, slackId: r.slack_user_id, name: r.slack_name, fixed: false }));
  const taken = !fixed || rows.some((r) => r.email === fixed.email || r.slackId === fixed.slackId);
  return taken ? rows : [...rows, { ...fixed, name: null, fixed: true }];
}

/** Someone as the panel knows them now. Only for an address whose session was verified when it was written down. */
const known = (email: string, access: Awaited<ReturnType<typeof readAccess>>): SessionUser => ({ email, emailVerified: true, access: access.get(email) });

/** Everyone who connected Slack and is still on the team. */
export async function slackPeople(db: Pick<Db, "select">, fixed: FixedAccount): Promise<SlackPerson[]> {
  const all = await accounts(db, fixed);
  const access = await readAccess(db, all.map((a) => a.email));
  return all.map(({ email, slackId }) => ({ user: known(email, access), slackId })).filter((p) => can(p.user, "view"));
}

/** Whose Slack account this is; null when nobody connected it. They may be on the team no more. */
export async function personOfSlack(db: Pick<Db, "select">, slackId: string, fixed: FixedAccount): Promise<SessionUser | null> {
  const account = (await accounts(db, fixed)).find((a) => a.slackId === slackId);
  return account ? known(account.email, await readAccess(db, [account.email])) : null;
}

export type SlackAccountDeps = {
  db: Db;
  user: () => Promise<SessionUser | null | undefined>;
  fixed: FixedAccount;
  now?: () => Date;
};

const clock = (deps: Pick<SlackAccountDeps, "now">) => (deps.now ?? (() => new Date()))();

/** What Settings shows of the viewer's own account. `fixed`: set where the panel is deployed, so there is nothing to disconnect. */
export type MySlack = { slackId: string; name: string | null; fixed: boolean } | null;

export async function mySlack({ db, user, fixed }: Pick<SlackAccountDeps, "db" | "user" | "fixed">): Promise<MySlack> {
  const me = await user();
  if (!can(me, "work")) return null;
  const account = (await accounts(db, fixed)).find((a) => a.email === me!.email);
  return account ? { slackId: account.slackId, name: account.name, fixed: account.fixed } : null;
}

/** A new code for whoever is signed in; it replaces the one they had. */
export async function startConnecting(deps: SlackAccountDeps): Promise<{ ok: true; command: string } | { ok: false; message: string }> {
  const me = await deps.user();
  if (!can(me, "work")) return { ok: false, message: REFUSED.work };
  const code = readCode(Array.from({ length: 8 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join(""));
  const values = { code_hash: hashOf(code), created_at: clock(deps) };
  await deps.db.insert(slackCodes).values({ email: me!.email, ...values }).onConflictDoUpdate({ target: slackCodes.email, set: values });
  return { ok: true, command: `${SLACK_COMMAND} connect ${code}` };
}

/** The code in `connect XXXX-XXXX`, "" for `connect` alone; null when the text is a job to file, such as "connect the login page". */
export function connectText(text: string): string | null {
  const match = /^connect(?:\s+([a-z]{4}-?[a-z]{4}))?$/i.exec(text.trim());
  // Eight letters are also a word, such as "database"; a code has no vowels.
  if (!match || (match[1] && /[aeiouy]/i.test(match[1]))) return null;
  return match[1] ?? "";
}

/** Connects the Slack account that typed the code to whoever got it, and says how it went. A code works once. */
export async function finishConnecting(deps: Pick<SlackAccountDeps, "db" | "now">, slackId: string, name: string | null, typed: string): Promise<string> {
  const now = clock(deps);
  return deps.db.transaction(async (tx) => {
    const [code] = await tx
      .delete(slackCodes)
      .where(and(eq(slackCodes.code_hash, hashOf(readCode(typed))), gt(slackCodes.created_at, new Date(now.getTime() - SLACK_CODE_TTL_MS))))
      .returning({ email: slackCodes.email });
    if (!code) return "This code isn't valid. It works once, for ten minutes: press Connect Slack in the panel's Settings for another.";
    // The account is whoever's proved it last.
    await tx.delete(slackAccounts).where(and(eq(slackAccounts.slack_user_id, slackId), ne(slackAccounts.email, code.email)));
    const account = { slack_user_id: slackId, slack_name: name, connected_at: now };
    await tx.insert(slackAccounts).values({ email: code.email, ...account }).onConflictDoUpdate({ target: slackAccounts.email, set: account });
    return `Connected to ${code.email}. What needs you comes here, and you can act on it from Slack as you do in the panel. If that isn't your address, get a code of your own in the panel and type it here.`;
  });
}

export async function disconnectSlack(deps: SlackAccountDeps): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const me = await deps.user();
  if (!me || !can(me, "work")) return { ok: false, message: REFUSED.work };
  await deps.db.delete(slackAccounts).where(eq(slackAccounts.email, me.email));
  return { ok: true, message: "Slack is disconnected. Nothing more is sent to you there." };
}

export type SlackTestDeps = SlackAccountDeps & { slack: Pick<SlackClient, "openDm" | "postMessage"> | null; secrets: readonly string[] };
export type SlackTestOutcome = { ok: true; message: string } | { ok: false; message: string };

/** Posts a test message to the viewer's own account, or for an admin to where the factory's notifications go. */
export async function sendTest(deps: SlackTestDeps, where: "me" | "everyone"): Promise<SlackTestOutcome> {
  const me = await deps.user();
  if (!me || !can(me, where === "me" ? "work" : "admin")) return { ok: false, message: where === "me" ? REFUSED.work : "Only an admin can do this." };
  if (!deps.slack) return { ok: false, message: "The panel has no SLACK_BOT_TOKEN yet." };
  const config = where === "everyone" ? parseNotificationConfig((await readNotifications(deps.db))?.config) : null;
  if (config?.target === "off") return { ok: false, message: "Notifications are off." };
  try {
    if (config?.target === "channel") {
      await deps.slack.postMessage(config.channelId!, renderTest(me.email));
      return { ok: true, message: `Sent to channel ${config.channelId}.` };
    }
    const mine = await mySlack(deps);
    if (!mine) return { ok: false, message: "Connect your own Slack account first, under Your jobs." };
    await deps.slack.postMessage(await deps.slack.openDm(mine.slackId), renderTest(me.email));
    return { ok: true, message: "Sent to your Slack messages." };
  } catch (error) {
    return { ok: false, message: `Slack didn't take it: ${redact(error instanceof Error ? error.message : String(error), deps.secrets)}` };
  }
}
