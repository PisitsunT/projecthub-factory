import type { IntentKind } from "../db/schema";
import { INTENT_ROUTES } from "../lib/runner-api/intents";
import type { PairingResult } from "../lib/t3-pairing";
import { api } from "./api";

export { INTENT_ROUTES, LEASE_MINUTES } from "../lib/runner-api/intents";

/**
 * How often a failing intent is tried before it is closed with its error. A pairing link is asked
 * for by someone watching the panel, so it fails at once rather than retrying for a day; so does
 * an approval after a few tries, since the owner sees the error and can approve again. A GitHub
 * review that waits on its job gives up after REVIEW_WAIT_MS, so its tries outlast that day.
 */
export const INTENT_ATTEMPTS = {
  claim: 50,
  stop: 50,
  answer: 50,
  merged: 50,
  recheck_conflicts: 50,
  open_t3: 1,
  approve_merge: 3,
  request_changes: 60,
  close_job: 50,
  // Each try may start an onboarding sandbox; a repo that keeps failing shows why on its row.
  onboard_repo: 10,
  rebuild_repo_image: 10,
  repo_push: 20,
  // The owner sees the error on the inbox item and can retry again.
  retry_stop: 3,
  // The owner sees the error on the inbox item and can retry again.
  retry_job: 3,
  // The owner watches Settings for the outcome and can send another.
  slack_test: 1,
} as const satisfies Record<IntentKind, number>;

/** An intent's result as the runner logs it: a pairing link only ever goes to the intent row. */
export function loggable(kind: IntentKind, result: object) {
  if (kind !== "open_t3" || !("pairUrl" in result)) return result;
  return { pairing: "minted", expiresAt: (result as Extract<PairingResult, { pairUrl: string }>).expiresAt };
}

/** Clears pairing links the panel never took once their token has expired. */
export const expirePairings = () => api("intents.expirePairings");

export type Delivery = "lease" | "receipt" | "skip";

/** The machine an intent waits for: a claim names it in detail, since the job may not exist yet; a retry goes by its job. */
export function pinnedTo(intent: { kind: IntentKind; detail: string | null }, target: string | null) {
  if (intent.kind === "claim") return intent.detail;
  return intent.kind === "retry_job" ? target : null;
}

/** `pinned` is the only machine that may run the job; its claim and retry wait for that machine, also while it is off. */
export function deliveryFor(kind: IntentKind, owner: string | null, me: string, hasSlack = false, pinned: string | null = null): Delivery {
  const route = INTENT_ROUTES[kind];
  switch (route) {
    case "any":
      return pinned === null || pinned === me ? "lease" : "skip";
    case "owner":
      return owner === null || owner === me ? "lease" : "skip";
    case "broadcast":
      return "receipt";
    case "slack":
      return hasSlack ? "lease" : "skip";
    default: {
      const unhandled: never = route;
      throw new Error(`no delivery for route ${String(unhandled)}`);
    }
  }
}

/** Takes an open intent for this machine. A lease that ran out belongs to a runner that crashed or hung. */
export const leaseIntent = (id: string, machineId?: string) => api("intents.lease", id, machineId);

/** Records that this machine took a broadcast; false when it already had. */
export const receiptIntent = (id: string, machineId?: string) => api("intents.receipt", id, machineId);

export const recordReceipt = (id: string, machineId: string, result: unknown) => api("intents.recordReceipt", { id, result: (JSON.stringify(result) ?? "").slice(0, 2000) }, machineId);

/** Closes a broadcast once no online machine is missing a receipt, or once it is too old to matter. */
export const closeBroadcast = (id: string) => api("intents.closeBroadcast", id);
