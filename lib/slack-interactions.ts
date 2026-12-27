import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { intents, jobs, slackMessages, type IntentKind, type JobRow, type SlackMessageRow } from "@/db/schema";
import { canIn, type SessionUser } from "@/lib/auth/owner";
import { REFUSED } from "@/lib/auth/roles";
import { attemptBranch } from "@/lib/factory";
import { followUpHint, MAX_FEEDBACK_CHARS, MAX_FOLLOW_UP_CHARS, MAX_RETRY_NOTE_CHARS, type InboxAction } from "@/lib/inbox";
import {
  answerQuestion,
  approveMerge,
  closeJob,
  describeOutcome,
  dismissJob,
  fileFollowUp,
  intentOutcome,
  requestChanges,
  retryFailed,
  retryStop,
  type InboxDeps,
  type InboxOutcome,
} from "@/lib/inbox-actions";
import { readAccess } from "@/lib/members";
import { mergeDecisionSchema } from "@/lib/merge-decision";
import { inScope, scopeOf } from "@/lib/scope";
import { eventOfMessage, ITEM_BLOCK_PREFIX, notifyEvents, PENDING_LABELS, redact, renderMessage, slackAction, SLACK_ACTION_IDS, type MessageFacts, type NotifyEvent } from "@/lib/slack";
import type { SlackClient } from "@/lib/slack-api";
import { NEW_JOB_CALLBACK_ID, newJobSubmitted, sendToFactory, shortcutSchema } from "@/lib/slack-new-job";
import { ephemeral, invalidSignature, NO_TOKEN, NOT_CONNECTED, parseJson, safeMessage, signedBody, uuidFrom } from "@/lib/slack-request";
import { branchCosts } from "@/lib/spend";

// Acting from Slack: the interactivity route (app/api/slack/interactions) hands every request here.
// A click on an open message's button, or a modal's submission, runs the same inbox action the
// panel runs (lib/inbox-actions.ts) as whoever connected that Slack account (lib/slack-accounts.ts),
// so Slack is one more front door to the same intents, with the same rights, and the runner does
// the rest. The "Send to factory" shortcut and the New job modal it opens are lib/slack-new-job.ts's.
// Slack wants an answer within 3 seconds, so the route acks and the work runs after it.

export { MAX_SKEW_SECONDS, NOT_CONNECTED, verifySignature } from "@/lib/slack-request";

export const ALREADY_RESOLVED = "This is already resolved; nothing was done.";
export const NOT_YOURS = "This job isn't yours, so nothing was done.";
export const ALREADY_SENT = "Someone already did this, so what you wrote was not sent.";

/**
 * The request id of one attempt at one action on one event, whoever acts: a double click, a second
 * modal, a second person or a Slack retry gets the same one, so it records one intent, files one
 * issue or posts one answer; a UUID, as the inbox actions want. `after` is the request id of the
 * attempt the runner refused.
 */
export const slackRequestId = (eventId: string, action: InboxAction, after = "") => uuidFrom(`slack:${eventId}:${action}${after && `:${after}`}`);

/** The intent each runner-handled action records, keyed panel:<kind>:<request id>. */
const INTENT_KINDS = {
  answer: "answer",
  approve: "approve_merge",
  request_changes: "request_changes",
  close: "close_job",
  retry_stop: "retry_stop",
  retry: "retry_job",
} as const satisfies Partial<Record<InboxAction, IntentKind>>;

/**
 * The request id for this click: the first attempt's, or the one after the last attempt the runner
 * refused, so the action can be tried again however the message was rendered since. Clicks while
 * an attempt is pending or done get that attempt's id, `taken`, and record nothing new.
 */
async function nextRequest(deps: InteractionDeps, eventId: string, action: InboxAction) {
  let id = slackRequestId(eventId, action);
  if (!(action in INTENT_KINDS)) return { id, taken: false };
  const kind = INTENT_KINDS[action as keyof typeof INTENT_KINDS];
  for (;;) {
    const [intent] = await deps.db.select().from(intents).where(eq(intents.id, `panel:${kind}:${id}`));
    if (!intent) return { id, taken: false };
    if (!intent.handled_at || describeOutcome(kind, intent.result).status !== "failed") return { id, taken: true };
    id = slackRequestId(eventId, action, id);
  }
}

const MODAL_ACTIONS = ["answer", "request_changes", "follow_up", "close", "retry"] as const satisfies readonly InboxAction[];
type ModalAction = (typeof MODAL_ACTIONS)[number];
const isModal = (action: InboxAction): action is ModalAction => (MODAL_ACTIONS as readonly string[]).includes(action);

/** The modal's one input. */
export const TEXT_BLOCK = "text";
const TEXT_ACTION = "text";
/** Slack's limit for a plain text input. */
const SLACK_INPUT_MAX = 3000;

const MODAL_TITLES: Record<ModalAction, string> = {
  answer: "Answer",
  request_changes: "Request changes",
  follow_up: "File a follow-up",
  close: "Close the job",
  retry: "Retry the job",
};

type ModalCopy = { title: string; label: string; hint: string; submit: string; optional: boolean; max: number };

function modalCopy(action: ModalAction, job: JobRow): ModalCopy {
  const title = MODAL_TITLES[action];
  switch (action) {
    case "answer":
      return { title, label: "Your answer", hint: "Posted on the issue as your reply; the agent resumes with it.", submit: "Send answer", optional: false, max: MAX_FEEDBACK_CHARS };
    case "request_changes":
      return { title, label: "What should change", hint: "Sent to the agent, which updates the same branch and PR.", submit: "Request changes", optional: false, max: MAX_FEEDBACK_CHARS };
    case "follow_up":
      return {
        title,
        label: "What the fix should do",
        hint: "Filed as a new Board task with the failed checks, the merged PR and why the revert failed; the factory picks it up as a new job.",
        submit: "File a follow-up",
        optional: false,
        max: MAX_FOLLOW_UP_CHARS,
      };
    case "close":
      return {
        title,
        label: "Reason (optional)",
        hint:
          job.stage === "failed"
            ? "Closes the pull request if it is still open and takes the job out of the inbox."
            : "Closes the pull request without merging, stops the agent and marks the job failed. Retry starts a new attempt.",
        submit: "Close the job",
        optional: true,
        max: 2000,
      };
    case "retry":
      return {
        title,
        label: "Note for the next attempt (optional)",
        hint: "Goes into the new attempt's first message and onto the issue as a comment. Leave it empty to retry as is.",
        submit: "Retry",
        optional: true,
        max: MAX_RETRY_NOTE_CHARS,
      };
    default: {
      const never: never = action;
      throw new Error(`unknown modal action ${String(never)}`);
    }
  }
}

const metadataSchema = z.object({ message: z.string(), responseUrl: z.string() });

/** A modal with only a note and no submit: what the click opens at once, and what it becomes if there is nothing to fill in. */
export function noteModal(action: ModalAction, text: string) {
  return {
    type: "modal",
    callback_id: SLACK_ACTION_IDS[action],
    title: { type: "plain_text", text: MODAL_TITLES[action] },
    close: { type: "plain_text", text: "Close" },
    blocks: [{ type: "section", text: { type: "plain_text", text } }],
  };
}
export const LOADING = "Loading…";

export function renderModal(action: ModalAction, item: Item, facts: MessageFacts, responseUrl: string) {
  const { job, event } = item;
  const copy = modalCopy(action, job);
  const clean = (text: string) => redact(text, facts.secrets).replace(/\s+/g, " ").trim().slice(0, 2000);
  const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const initial = action === "follow_up" ? followUpHint(job, mergeDecisionSchema.safeParse(job.merge_decision).data ?? null) : undefined;
  return {
    type: "modal",
    callback_id: SLACK_ACTION_IDS[action],
    private_metadata: JSON.stringify({ message: item.row.id, responseUrl } satisfies z.infer<typeof metadataSchema>),
    title: { type: "plain_text", text: copy.title },
    submit: { type: "plain_text", text: copy.submit },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*${escape(job.key)} · ${escape(clean(job.title))}*\n${escape(clean(event.reason))}` } },
      {
        type: "input",
        block_id: TEXT_BLOCK,
        optional: copy.optional,
        label: { type: "plain_text", text: copy.label },
        hint: { type: "plain_text", text: copy.hint },
        element: {
          type: "plain_text_input",
          action_id: TEXT_ACTION,
          multiline: true,
          max_length: Math.min(copy.max, SLACK_INPUT_MAX),
          ...(initial && { initial_value: initial }),
        },
      },
    ],
  };
}

export type InteractionDeps = {
  signingSecret: string | undefined;
  db: InboxDeps["db"];
  /** Whose Slack account this is, with what they may do now; null when nobody connected it. */
  personOf: (slackId: string) => Promise<SessionUser | null>;
  /** The inbox and new-job actions' deps, acting as `user`. */
  inboxAs: (user: InboxDeps["user"]) => InboxDeps;
  /** Connects a Slack account with a code from the panel, and says how it went. */
  connect: (slackId: string, name: string | null, code: string) => Promise<string>;
  slack: Pick<SlackClient, "update" | "openView" | "updateView" | "postMessage" | "openDm" | "permalink"> | null;
  /** Posts to a click's response_url. */
  respond: (url: string, body: object) => Promise<void>;
  panelUrl: string;
  secrets: readonly string[];
  /** Runs work after the ack; next/server's after in the route. */
  after: (task: () => Promise<void>) => void;
  now?: () => number;
  /** How often, and how long, an action follows its intent; once it stops following, the notifier has the last word. */
  pollMs?: number;
  followMs?: number;
};

/** The deps of someone who connected their Slack account. */
export type Acting = InteractionDeps & { slackId: string; user: SessionUser; inbox: InboxDeps };

/** Null for a Slack account nobody connected. */
export async function actingAs(deps: InteractionDeps, slackId: string): Promise<Acting | null> {
  const user = await deps.personOf(slackId);
  return user && { ...deps, slackId, user, inbox: deps.inboxAs(async () => user) };
}

type Item = { row: SlackMessageRow; job: JobRow; event: NotifyEvent<JobRow> };

/** The open message and the event it is about, or why this person can't act on it: it resolved, or the panel would refuse them too. */
async function openItem({ db, user }: Acting, id: string, action: InboxAction): Promise<Item | string> {
  const [row] = await db.select().from(slackMessages).where(eq(slackMessages.id, id));
  if (!row || row.state !== "open") return ALREADY_RESOLVED;
  const [job] = await db.select().from(jobs).where(eq(jobs.id, row.job_id));
  if (!job) return ALREADY_RESOLVED;
  if (!inScope(scopeOf(user), job)) return NOT_YOURS;
  if (!canIn(user, "work", job.project)) return REFUSED.work;
  if (action === "approve" && !canIn(user, "merge", job.project)) return REFUSED.merge;
  const event = notifyEvents([job]).find((e) => e.id === eventOfMessage(row.id) && e.open);
  return event ? { row, job, event } : ALREADY_RESOLVED;
}

/** Every open message about the event, each with whether its reader may merge; those of someone who no longer sees the job are the notifier's to close. */
async function openMessages({ db }: InteractionDeps, { job, event }: Item) {
  const rows = (await db.select().from(slackMessages).where(and(eq(slackMessages.job_id, job.id), eq(slackMessages.state, "open")))).filter((r) => eventOfMessage(r.id) === event.id);
  const access = await readAccess(db, rows.flatMap((r) => r.person ?? []));
  return rows.flatMap((row) => {
    if (!row.channel || !row.ts) return [];
    const reader = row.person ? { email: row.person, emailVerified: true, access: access.get(row.person) } : null;
    if (reader && !inScope(scopeOf(reader), job)) return [];
    return [{ id: row.id, channel: row.channel, ts: row.ts, canMerge: !reader || canIn(reader, "merge", job.project) }];
  });
}

async function messageFacts(deps: InteractionDeps, job: JobRow): Promise<MessageFacts> {
  const branch = attemptBranch(job.key, job.attempt);
  const costs = await branchCosts(deps.db, [branch]);
  return { panelUrl: deps.panelUrl, spend: costs[branch] ?? null, secrets: deps.secrets };
}

function runAction(inbox: InboxDeps, action: InboxAction, job: JobRow, requestId: string, text: string): Promise<InboxOutcome> {
  switch (action) {
    case "answer":
      return answerQuestion(inbox, job.id, requestId, text);
    case "approve": {
      const decision = mergeDecisionSchema.safeParse(job.merge_decision).data;
      return approveMerge(inbox, job.id, requestId, decision?.review?.headSha ?? decision?.headSha ?? null);
    }
    case "request_changes":
      return requestChanges(inbox, job.id, requestId, text);
    case "follow_up":
      return fileFollowUp(inbox, job.id, requestId, text);
    case "close":
      return closeJob(inbox, job.id, requestId, text);
    case "dismiss":
      return dismissJob(inbox, job.id);
    case "retry_stop":
      return retryStop(inbox, job.id, requestId);
    case "retry":
      return retryFailed(inbox, job.id, requestId, text);
    default: {
      const never: never = action;
      throw new Error(`unknown inbox action ${String(never)}`);
    }
  }
}

/** Follows the intent until the runner handled it, as the panel's detail pane does. */
async function follow(deps: Acting, intentId: string): Promise<InboxOutcome> {
  const pollMs = deps.pollMs ?? 2_000;
  const deadline = Date.now() + (deps.followMs ?? 50_000);
  for (;;) {
    const outcome = await intentOutcome(deps.inbox, intentId);
    if (outcome.status === "failed") return { ok: false, message: outcome.message };
    if (outcome.status === "done") return { ok: true, intentId };
    if (Date.now() + pollMs > deadline) return { ok: true, intentId };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Shows the pending state to everyone who has the message, runs the action and follows its intent. A
 * refusal puts the buttons back and says why; otherwise the notifier edits the messages to their
 * resolution.
 */
async function act(deps: Acting, item: Item, action: InboxAction, text: string, reply: (text: string) => Promise<void>) {
  const request = await nextRequest(deps, item.event.id, action);
  // Words are lost without a word when someone else's came first; a click asks for the same thing.
  if (request.taken && isModal(action)) return reply(ALREADY_SENT);
  const [facts, messages] = await Promise.all([messageFacts(deps, item.job), openMessages(deps, item)]);
  const show = (pending: string | null) =>
    Promise.all(
      messages.map(async ({ id, channel, ts, canMerge }) => {
        try {
          await deps.slack?.update(channel, ts, renderMessage({ ...item.event, id }, { ...facts, canMerge }, null, pending));
        } catch (error) {
          console.error(`slack: update ${id} failed: ${safeMessage(deps.secrets, error)}`);
        }
      }),
    );
  await show(PENDING_LABELS[action]);
  let outcome: InboxOutcome;
  try {
    outcome = await runAction(deps.inbox, action, item.job, request.id, text);
    if (outcome.ok && outcome.intentId) outcome = await follow(deps, outcome.intentId);
  } catch (error) {
    outcome = { ok: false, message: safeMessage(deps.secrets, error) };
  }
  if (!outcome.ok) {
    await show(null);
    await reply(outcome.message);
  } else if (outcome.message) {
    await reply(outcome.message);
  }
}

const userSchema = z.object({ id: z.string() });
const blockActionsSchema = z.object({
  type: z.literal("block_actions"),
  user: userSchema,
  trigger_id: z.string(),
  response_url: z.string(),
  actions: z.array(z.object({ action_id: z.string(), block_id: z.string() })),
});
const viewSubmissionSchema = z.object({
  type: z.literal("view_submission"),
  user: userSchema,
  view: z.object({
    callback_id: z.string(),
    private_metadata: z.string(),
    state: z.object({ values: z.record(z.string(), z.record(z.string(), z.object({ value: z.string().nullish() }))) }),
  }),
});

const ack = () => new Response(null, { status: 200 });

/** Every request Slack sends to the interactivity URL. The signature is checked before anything is read. */
export async function handleInteraction(request: Request, deps: InteractionDeps): Promise<Response> {
  const body = await signedBody(request, deps.signingSecret, deps.now?.() ?? Date.now());
  if (body === null) return invalidSignature();
  const payload = parseJson(new URLSearchParams(body).get("payload") ?? "");

  const click = blockActionsSchema.safeParse(payload);
  if (click.success) return clicked(deps, click.data);
  const submission = viewSubmissionSchema.safeParse(payload);
  if (submission.success) {
    const me = await actingAs(deps, submission.data.user.id);
    return submission.data.view.callback_id === NEW_JOB_CALLBACK_ID ? newJobSubmitted(deps, payload, me) : submitted(me, submission.data);
  }
  const shortcut = shortcutSchema.safeParse(payload);
  if (shortcut.success) return sendToFactory(deps, shortcut.data);
  // Clicks on link buttons, closed modals and anything else Slack sends need only the ack.
  return ack();
}

async function clicked(deps: InteractionDeps, payload: z.infer<typeof blockActionsSchema>) {
  const [button] = payload.actions;
  const action = button ? slackAction(button.action_id) : null;
  if (!button || !action) return ack();
  const reply = (text: string) => deps.respond(payload.response_url, ephemeral(deps.secrets, text));
  const { slack } = deps;
  // The trigger id expires 3 seconds after the click, so a modal opens before the ack and before any
  // read, who clicked included; the item, or why there is none for them, is filled in afterwards.
  let view: { id: string; hash?: string } | null = null;
  let openError: unknown = null;
  if (slack && isModal(action)) {
    try {
      view = await slack.openView(payload.trigger_id, noteModal(action, LOADING));
    } catch (error) {
      openError = error;
    }
  }
  deps.after(async () => {
    try {
      if (!slack) return await reply(NO_TOKEN);
      if (openError) throw openError;
      const read = async () => {
        const me = await actingAs(deps, payload.user.id);
        if (!me) return NOT_CONNECTED;
        if (!button.block_id.startsWith(ITEM_BLOCK_PREFIX)) return ALREADY_RESOLVED;
        const item = await openItem(me, button.block_id.slice(ITEM_BLOCK_PREFIX.length), action);
        return typeof item === "string" ? item : { me, item };
      };
      if (view && isModal(action)) {
        try {
          const found = await read();
          const next =
            typeof found === "string" ? noteModal(action, found) : renderModal(action, found.item, await messageFacts(deps, found.item.job), payload.response_url);
          await slack.updateView(view.id, next, view.hash);
        } catch (error) {
          await slack.updateView(view.id, noteModal(action, safeMessage(deps.secrets, error))).catch(() => undefined);
          throw error;
        }
        return;
      }
      const found = await read();
      if (typeof found === "string") return await reply(found);
      await act(found.me, found.item, action, "", reply);
    } catch (error) {
      await reply(safeMessage(deps.secrets, error)).catch(() => undefined);
    }
  });
  return ack();
}

/** A modal's submission: refused inline while the modal is open, else acked (which closes it) and acted on. */
async function submitted(deps: Acting | null, payload: z.infer<typeof viewSubmissionSchema>) {
  const action = slackAction(payload.view.callback_id);
  if (!action) return ack();
  const refuse = (message: string) => Response.json({ response_action: "errors", errors: { [TEXT_BLOCK]: message } });
  if (!deps) return refuse(NOT_CONNECTED);
  const meta = metadataSchema.safeParse(parseJson(payload.view.private_metadata));
  if (!meta.success) return refuse("This form can't be read; open it again from the message.");
  const item = await openItem(deps, meta.data.message, action);
  if (typeof item === "string") return refuse(item);
  const text = payload.view.state.values[TEXT_BLOCK]?.[TEXT_ACTION]?.value ?? "";
  const reply = (message: string) => deps.respond(meta.data.responseUrl, ephemeral(deps.secrets, message));
  deps.after(async () => {
    try {
      await act(deps, item, action, text, reply);
    } catch (error) {
      await reply(safeMessage(deps.secrets, error)).catch(() => undefined);
    }
  });
  return ack();
}
