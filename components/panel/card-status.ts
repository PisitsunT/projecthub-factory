// Ordering of the card's status badge adapted from ski043/marshal-factory-v2 (MIT), see LICENSES/marshal-factory-v2.txt.
import { handedOver } from "@/lib/inbox";
import { ciOf, type MergeDecision } from "@/lib/merge-decision";
import { stopLine } from "@/lib/stop";
import { showsDecision, type BoardCard } from "./cards";
import { STAGE_META } from "./stages";

export type CardStatus = {
  label: string;
  tone: "warning" | "error" | "success" | "info" | "outline";
  busy?: true;
  title?: string;
};

type StatusCard = Pick<BoardCard, "stage" | "stop" | "question" | "mergeDecision" | "nudgedAt" | "latest" | "sourceLink">;

const reasonsOf = (decision: MergeDecision | null) => decision?.reasons.join(" ") || undefined;

/** A PR the factory leaves to the owner. */
function reviewStatus(decision: MergeDecision | null): CardStatus {
  const title = reasonsOf(decision);
  if (decision && ciOf(decision) === "failed") return { label: "CI failed", tone: "error", title };
  if (decision?.outcome === "merge" && decision.autonomy === "trial") return { label: "Ready to merge", tone: "success", title };
  return { label: "Review", tone: "info", title };
}

/** A PR that is still the factory's; null once it is merged, which the watch speaks for. */
function factoryStatus(decision: MergeDecision): CardStatus | null {
  if (decision.merged) return null;
  const title = reasonsOf(decision);
  if (decision.merging || decision.outcome === "merge") return { label: "Merging", tone: "success", busy: true, title };
  if (ciOf(decision) === "running") return { label: "CI running", tone: "outline", busy: true, title };
  return decision.outcome === "pending" ? { label: "Checking", tone: "outline", busy: true, title } : null;
}

function watchStatus(decision: MergeDecision | null): CardStatus | null {
  const watch = decision?.merged && decision.watch;
  if (!watch) return null;
  switch (watch.state) {
    case "watching":
      return { label: "Watching", tone: "outline", busy: true, title: reasonsOf(decision) };
    case "reverted":
      return { label: "Reverted", tone: "error", title: reasonsOf(decision) };
    case "revert_failed":
      return { label: "Revert failed", tone: "error", title: watch.reason ?? undefined };
    case "green":
    case "expired":
      return null;
    default: {
      const never: never = watch.state;
      throw new Error(`unknown watch state ${String(never)}`);
    }
  }
}

/** The one badge a board card shows: the first that applies, what waits on a person first; null when nothing is worth saying. */
export function cardStatus(card: StatusCard): CardStatus | null {
  const { stage, mergeDecision: decision } = card;
  const stop = card.stop?.view;
  if (stop?.kind === "unconfirmed") return { label: "Check stop", tone: "error", title: `${stopLine(stop)} · ${stop.reason}` };
  if (stage === "waiting") return { label: "Question", tone: "warning", title: card.question ?? undefined };
  const watch = watchStatus(decision);
  if (watch?.label === "Revert failed") return watch;
  const inPr = stage === "pr" && showsDecision(card);
  if (inPr && handedOver(decision)) return reviewStatus(decision);
  if (stop?.kind === "stopping") return { label: "Stopping", tone: "warning", busy: true, title: stopLine(stop) };
  if (card.nudgedAt) return { label: "Stuck", tone: "warning", title: "The watchdog nudged this run; it fails if nothing moves" };
  const factory = inPr && decision ? factoryStatus(decision) : null;
  if (factory) return factory;
  if (watch) return watch;
  if (stage === "failed" && stop?.kind === "confirmed") return { label: "Stopped", tone: "outline", title: stop.evidence };
  if (card.latest?.status === "active" && stage !== "merged" && stage !== "failed") return { label: "Working", tone: "outline", busy: true };
  return null;
}

/** The badge of a card in Needs you or Finished, which always has one: its status, else how it ended. */
export function outcomeStatus(card: StatusCard): CardStatus {
  const status = cardStatus(card);
  if (status && status.label !== "Working") return status;
  switch (card.stage) {
    case "merged":
      return { label: "Merged", tone: "success" };
    case "failed":
      return { label: "Failed", tone: "error" };
    default:
      return { label: STAGE_META[card.stage].label, tone: "outline" };
  }
}
