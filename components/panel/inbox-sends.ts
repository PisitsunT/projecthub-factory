"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { inboxIntentOutcome } from "@/app/actions/inbox";
import { toastManager } from "@/components/ui/toast";
import type { JobRow } from "@/db/schema";
import type { InboxAction, InboxItem } from "@/lib/inbox";
import type { InboxOutcome, IntentOutcome } from "@/lib/inbox-actions";
import { parseStop } from "@/lib/stop";

// Sending an inbox action and following it until the runner handled it. The Inbox goes on to the next
// item once an action is recorded, so what became of it is kept here, outside the pane. Run detail and
// its Merge stay on the job, so they keep theirs to themselves.

const POLL_MS = 1_500;
/** The runner works one step at a time, so a busy queue can hold a request for a few minutes. */
const GIVE_UP_MS = 4 * 60_000;
const SLOW_MS = 15_000;
/** How long a handled item stays put for the live feed to take it away, before it can be acted on again. */
const LEAVES_MS = 15_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `sending` until the panel recorded it, `waiting` and then `slow` until the runner handled it, then `done`. */
export type Busy = { action: InboxAction; state: "sending" | "waiting" | "slow" | "done" };

type Run = (action: InboxAction, send: () => Promise<InboxOutcome>, done: string, onDone?: () => void) => Promise<void>;

/** One place to act from: what is on its way, why the last one was refused, and how to send one. */
export type Sender = { busy: Busy | null; error: string | null; run: Run };

type Steps = { alive: () => boolean; onSent?: () => void; onState: (state: Busy["state"]) => void };

/** Records an action, then follows its intent for as long as anyone is there to hear. */
async function carryOut(send: () => Promise<InboxOutcome>, done: string, { alive, onSent, onState }: Steps): Promise<IntentOutcome> {
  const sent = await send().catch((e: unknown): InboxOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
  if (!sent.ok) return { status: "failed", message: sent.message };
  onState("waiting");
  onSent?.();
  if (!sent.intentId) return { status: "done", message: sent.message ?? done };
  const started = Date.now();
  while (alive()) {
    await sleep(POLL_MS);
    const outcome = await inboxIntentOutcome(sent.intentId).catch((): IntentOutcome => ({ status: "pending" }));
    if (outcome.status !== "pending") return outcome;
    if (Date.now() - started > GIVE_UP_MS) {
      return { status: "failed", message: "The runner hasn't picked this up yet. Check that it is online on the Machines page; it acts on the request once it is." };
    }
    if (Date.now() - started > SLOW_MS) onState("slow");
  }
  return { status: "pending" };
}

/**
 * Runs one action at a time for as long as the component is there. Success is a toast; a refusal
 * stays inline until the next try.
 */
export function useInboxAction(): Sender {
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A second click can land before React re-renders the disabled button.
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run: Run = async (action, send, done, onDone) => {
    if (running.current) return;
    running.current = true;
    setBusy({ action, state: "sending" });
    setError(null);
    const outcome = await carryOut(send, done, { alive: () => mounted.current, onState: (state) => mounted.current && setBusy({ action, state }) });
    running.current = false;
    // Said even when the item left the page, which is how success usually looks.
    if (outcome.status === "done") toastManager.add({ type: "success", title: outcome.message });
    if (!mounted.current) return;
    setBusy(null);
    if (outcome.status === "done") onDone?.();
    if (outcome.status === "failed") setError(outcome.message);
  };

  return { busy, error, run };
}

/** An item as it waits now; the same job back in the inbox later is another one. Not by `at`, which can be the job's last write of any kind. */
export const itemId = ({ job, kind }: InboxItem<JobRow>) => [job.id, kind, job.attempt, job.stage_event_id, job.stage_at?.getTime(), parseStop(job.stop)?.settledAt].join(":");

export type Sent = { busy: Busy | null; error: string | null };

let sends: ReadonlyMap<string, Sent> = new Map();
const listeners = new Set<() => void>();

function put(id: string, sent: Sent | null) {
  const next = new Map(sends);
  if (sent) next.set(id, sent);
  else next.delete(id);
  sends = next;
  listeners.forEach((l) => l());
}

const NONE: ReadonlyMap<string, Sent> = new Map();

/** What was sent from the Inbox since the page loaded, by item. */
export const useInboxSends = () =>
  useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    () => sends,
    () => NONE,
  );

/**
 * Sends an action on an inbox item. `onSent` is called once it is recorded; one the panel refuses
 * before that only shows on the item. What the runner refuses is a toast too, since the item may
 * be out of sight by then.
 */
export async function sendFromInbox(item: { id: string; label: string }, onSent: () => void, ...[action, send, done, onDone]: Parameters<Run>) {
  if (sends.get(item.id)?.busy) return;
  const state = (state: Busy["state"]) => put(item.id, { busy: { action, state }, error: null });
  let recorded = false;
  state("sending");
  const outcome = await carryOut(send, done, {
    alive: () => true,
    onState: state,
    onSent: () => {
      recorded = true;
      onSent();
    },
  });
  if (outcome.status === "failed") {
    put(item.id, { busy: null, error: outcome.message });
    if (recorded) toastManager.add({ type: "error", title: outcome.message, description: item.label });
    return;
  }
  state("done");
  drafts.delete(draftId(item.id, action));
  toastManager.add({ type: "success", title: outcome.status === "done" ? outcome.message : done, description: item.label });
  onDone?.();
  setTimeout(() => sends.get(item.id)?.busy?.state === "done" && put(item.id, null), LEAVES_MS);
}

/** What was typed on an item and not yet carried out, so looking at another one, or a refusal, doesn't lose it. */
const drafts = new Map<string, string>();
const draftId = (id: string, action: InboxAction) => `${id}:${action}`;

export type Drafts = { read: (action: InboxAction) => string | undefined; write: (action: InboxAction, text: string | null) => void };

export const draftsOf = (id: string): Drafts => ({
  read: (action) => drafts.get(draftId(id, action)),
  write: (action, text) => void (text ? drafts.set(draftId(id, action), text) : drafts.delete(draftId(id, action))),
});

export const hasDraft = (id: string) => [...drafts.keys()].some((key) => key.startsWith(`${id}:`));
