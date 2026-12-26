"use client";

import { FilePlusIcon, GitMergeIcon, MessageSquareReplyIcon, OctagonXIcon, RotateCcwIcon, SendIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { answerQuestion, approveMerge, closeJob, dismissJob, fileFollowUp, requestChanges, retryFailed, retryStop } from "@/app/actions/inbox";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { JobRow } from "@/db/schema";
import { followUpHint, INBOX_ACTIONS, MAX_FEEDBACK_CHARS, MAX_FOLLOW_UP_CHARS, MAX_RETRY_NOTE_CHARS, type InboxAction, type InboxKind } from "@/lib/inbox";
import type { MergeDecision } from "@/lib/merge-decision";
import { mergeOnGithub } from "@/lib/trusted-checks";
import { useCanIn } from "./access";
import { prNumberOf } from "./cards";
import { leaveOnEscape } from "./full-view";
import type { Busy, Drafts, Sender } from "./inbox-sends";
import { MergeOnGithub } from "./merge-on-github";
import { useUnsaved } from "./unsaved";

const WAITING: Record<Busy["state"], string> = {
  sending: "Sending…",
  waiting: "Sent. Waiting for the runner…",
  slow: "Sent. Still waiting; the runner finishes its current step first.",
  done: "Done.",
};

export function Waiting({ busy }: { busy: Busy | null }) {
  if (!busy) return null;
  return (
    <p className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
      {busy.state !== "done" && <Spinner className="size-3" />}
      {WAITING[busy.state]}
    </p>
  );
}

/** A textarea that sends with ⌘↵ and says what it sends. */
function Compose({
  label,
  description,
  placeholder,
  initial = "",
  draft,
  onDraft,
  maxLength = MAX_FEEDBACK_CHARS,
  submit,
  icon,
  autoFocus,
  disabled,
  loading,
  onSend,
  onCancel,
}: {
  label: string;
  description: string;
  placeholder: string;
  /** Text the box starts with, to edit before sending. */
  initial?: string;
  /** What was typed here before, in place of `initial`. */
  draft: string | undefined;
  /** Null once there is nothing to keep. */
  onDraft: ((text: string | null) => void) | undefined;
  maxLength?: number;
  submit: string;
  icon: ReactNode;
  autoFocus: boolean;
  disabled: boolean;
  loading: boolean;
  onSend: (text: string, clear: () => void) => void;
  /** Absent where the box is all there is. */
  onCancel?: () => void;
}) {
  const [text, setText] = useState(draft ?? initial);
  const changed = text.trim() !== "" && text !== initial;
  useUnsaved("your reply",() => changed && !loading);
  const send = () => !disabled && text.trim() && onSend(text, () => setText(""));
  return (
    <div className="flex w-full flex-col gap-2" onKeyDown={onCancel && !changed ? leaveOnEscape(onCancel) : undefined}>
      <Textarea
        aria-label={label}
        value={text}
        // Opened by a press of the button that asks for the text.
        autoFocus={autoFocus}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          onDraft?.(next.trim() === "" || next === initial ? null : next);
        }}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="flex w-full flex-wrap items-center justify-end gap-2">
        <p className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">{description}</p>
        {onCancel && (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button size="sm" disabled={disabled || !text.trim()} loading={loading} onClick={send}>
          {icon}
          {submit}
          <Kbd className="ms-1 hidden bg-primary-foreground/16 text-primary-foreground sm:inline-flex">⌘↵</Kbd>
        </Button>
      </div>
    </div>
  );
}

/** What a merge does, before it is asked for. It says which commit, as the runner merges no other. */
function ConfirmMerge({ job, headSha, disabled, onCancel, onMerge }: { job: JobRow; headSha: string | null; disabled: boolean; onCancel: () => void; onMerge: () => void }) {
  const number = prNumberOf(job.pr_url);
  return (
    <div role="group" aria-label="Confirm the merge" className="flex flex-col gap-3" onKeyDown={leaveOnEscape(onCancel)}>
      <div className="flex flex-col gap-1">
        <p className="font-medium">
          Merge pull request{number && ` #${number}`} into {job.base_branch ? <span className="font-mono">{job.base_branch}</span> : "the base branch"}?
        </p>
        <p className="text-xs text-muted-foreground">
          {headSha ? (
            <>
              Commit <span className="font-mono">{headSha.slice(0, 7)}</span>
            </>
          ) : (
            "The latest commit"
          )}
          . The factory then watches the branch. A newer push, a red or running check, a conflict, or GitHub refusing the merge still stops it.
        </p>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        {/* Not Merge, so pressing Enter twice doesn't merge. */}
        <Button size="sm" variant="ghost" autoFocus onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" disabled={disabled} onClick={onMerge}>
          <GitMergeIcon data-icon="inline-start" />
          Merge
        </Button>
      </div>
    </div>
  );
}

function CloseButton({ job, kind, disabled, loading, onClose }: { job: JobRow; kind: InboxKind; disabled: boolean; loading: boolean; onClose: (reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const failing = kind !== "failed";
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger disabled={disabled} render={<Button size="sm" variant="ghost" className="text-destructive-foreground" loading={loading} />}>Close…</AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Close {job.key}?</AlertDialogTitle>
          <AlertDialogDescription>
            {failing
              ? "Closes the pull request without merging, stops the agent and marks the job failed. Retry starts a new attempt."
              : "Closes the pull request if it is still open and takes the job out of the inbox."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="px-6 pb-6">
          <Field>
            <FieldLabel>Reason (optional)</FieldLabel>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} placeholder="Why it's closed" />
            <FieldDescription>Kept in the job&apos;s history.</FieldDescription>
          </Field>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              setOpen(false);
              onClose(reason);
            }}
          >
            Close the job
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** What takes the buttons' place once pressed: a box to write in, or the merge to confirm. */
type Step = "request_changes" | "retry" | "follow_up" | "approve";
const WRITTEN = ["request_changes", "retry", "follow_up"] as const satisfies readonly Step[];

/** The actions an inbox item offers, each recorded for the job's runner. */
export function InboxActions({
  job,
  kind,
  decision,
  headSha,
  files,
  reviewReady,
  approve = true,
  drafts,
  sender: { busy, error, run },
}: {
  job: JobRow;
  kind: InboxKind;
  decision: MergeDecision | null;
  headSha: string | null;
  /** The changed files the review lists; empty until it loads. */
  files: readonly string[];
  reviewReady: boolean;
  /** False where something else on the page merges the pull request. */
  approve?: boolean;
  /** Where text half typed is kept; absent where it goes with the page. */
  drafts?: Drafts;
  sender: Sender;
}) {
  const actions: readonly InboxAction[] = INBOX_ACTIONS[kind];
  const has = (a: InboxAction) => actions.includes(a) && (approve || a !== "approve");
  const [step, setStep] = useState<Step | null>(() => WRITTEN.find((a) => has(a) && drafts?.read(a) !== undefined) ?? null);
  const [pressed, setPressed] = useState(false);
  const disabled = busy !== null;
  const loading = (a: InboxAction) => busy?.action === a && busy.state !== "done";
  const requestId = () => crypto.randomUUID();
  const onGithub = mergeOnGithub(files);
  const work = useCanIn("work", job.project);
  const merge = useCanIn("merge", job.project);
  if (!work) return <p className="text-sm text-muted-foreground">You can view this, not act on it.</p>;

  const go = (next: Step | null) => {
    setPressed(next !== null);
    setStep(next);
  };
  const box = (action: InboxAction) => ({
    draft: drafts?.read(action),
    onDraft: drafts && ((text: string | null) => drafts.write(action, text)),
    autoFocus: pressed,
    disabled,
    loading: loading(action),
  });
  const cancel = (action: InboxAction) => () => {
    drafts?.write(action, null);
    go(null);
  };
  const sent = (clear: () => void) => () => {
    clear();
    go(null);
  };

  const main = () => {
    if (has("answer")) {
      return (
        <Compose
          {...box("answer")}
          label="Your answer"
          description="Posted on the task or issue as your reply; the agent goes on with it."
          placeholder="Your answer"
          submit="Send answer"
          icon={<SendIcon data-icon="inline-start" />}
          onSend={(text, clear) => void run("answer", () => answerQuestion(job.id, requestId(), text), "Answer sent.", clear)}
        />
      );
    }
    switch (step) {
      case "request_changes":
        return (
          <Compose
            {...box("request_changes")}
            label="What should change"
            description="Sent to the agent, which updates the same branch and pull request."
            placeholder="What should change"
            submit="Send to the agent"
            icon={<MessageSquareReplyIcon data-icon="inline-start" />}
            onCancel={cancel("request_changes")}
            onSend={(text, clear) => void run("request_changes", () => requestChanges(job.id, requestId(), text), "Sent to the agent.", sent(clear))}
          />
        );
      case "retry":
        return (
          <Compose
            {...box("retry")}
            label="Note for the next attempt"
            description="Starts a new attempt on a new branch. The note goes to the agent and onto the task or issue."
            placeholder="What should it do differently?"
            maxLength={MAX_RETRY_NOTE_CHARS}
            submit="Retry"
            icon={<RotateCcwIcon data-icon="inline-start" />}
            onCancel={cancel("retry")}
            onSend={(text, clear) => void run("retry", () => retryFailed(job.id, requestId(), text), "Retry queued.", sent(clear))}
          />
        );
      case "follow_up":
        return (
          <Compose
            {...box("follow_up")}
            label="What the fix should do"
            description="Files a Board task with the failed checks, the merged pull request and why the revert failed; the factory picks it up as a new job."
            placeholder="What the fix should do"
            initial={followUpHint(job, decision)}
            maxLength={MAX_FOLLOW_UP_CHARS}
            submit="File it"
            icon={<FilePlusIcon data-icon="inline-start" />}
            onCancel={cancel("follow_up")}
            onSend={(text, clear) => void run("follow_up", () => fileFollowUp(job.id, requestId(), text), "Filed the follow-up.", sent(clear))}
          />
        );
      case "approve":
        return (
          <ConfirmMerge
            job={job}
            headSha={headSha}
            disabled={disabled || !reviewReady}
            onCancel={() => go(null)}
            onMerge={() => {
              go(null);
              void run("approve", () => approveMerge(job.id, requestId(), headSha), "Merged.");
            }}
          />
        );
      case null:
        return buttons();
      default: {
        const never: never = step;
        throw new Error(`unknown step ${String(never)}`);
      }
    }
  };

  const buttons = () => (
    <div className="flex flex-wrap items-center gap-2">
      {has("approve") && !merge && <p className="w-full text-sm text-muted-foreground">Someone who may merge has to approve this pull request.</p>}
      {has("approve") && merge && onGithub && job.pr_url && <MergeOnGithub reason={onGithub} prUrl={job.pr_url} />}
      {has("approve") && merge && !(onGithub && job.pr_url) && (
        <Button size="sm" disabled={disabled || !reviewReady} loading={loading("approve")} onClick={() => go("approve")}>
          <GitMergeIcon data-icon="inline-start" />
          Approve and merge…
        </Button>
      )}
      {has("request_changes") && (
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => go("request_changes")}>
          Request changes
        </Button>
      )}
      {has("retry") && (
        <>
          <Button size="sm" disabled={disabled} loading={loading("retry")} onClick={() => void run("retry", () => retryFailed(job.id, requestId(), ""), "Retry queued.")}>
            <RotateCcwIcon data-icon="inline-start" />
            Retry
          </Button>
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => go("retry")}>
            Retry with a note
          </Button>
        </>
      )}
      {has("follow_up") && (
        <Button size="sm" disabled={disabled} onClick={() => go("follow_up")}>
          <FilePlusIcon data-icon="inline-start" />
          File a follow-up
        </Button>
      )}
      {has("retry_stop") && (
        <Button size="sm" disabled={disabled} loading={loading("retry_stop")} onClick={() => void run("retry_stop", () => retryStop(job.id, requestId()), "Interrupting again.")}>
          <OctagonXIcon data-icon="inline-start" />
          Retry stop
        </Button>
      )}
      <span className="ms-auto flex items-center gap-1">
        {has("dismiss") && (
          <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={disabled} loading={loading("dismiss")} onClick={() => void run("dismiss", () => dismissJob(job.id), "Dismissed from the inbox.")}>
            Dismiss
          </Button>
        )}
        {has("close") && (
          <CloseButton job={job} kind={kind} disabled={disabled} loading={loading("close")} onClose={(reason) => void run("close", () => closeJob(job.id, requestId(), reason), "Closed.")} />
        )}
      </span>
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      {error && (
        <Alert variant="error">
          <AlertDescription className="wrap-anywhere">{error}</AlertDescription>
        </Alert>
      )}
      {main()}
      <Waiting busy={busy} />
    </div>
  );
}
