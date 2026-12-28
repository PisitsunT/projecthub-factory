"use client";

import { ArrowLeftIcon, ChevronDownIcon, ChevronUpIcon, ExternalLinkIcon } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import type { JobRow } from "@/db/schema";
import { teamReasons } from "@/lib/agent-team";
import { parseAssessment } from "@/lib/assessment";
import { dimensionsSummary, flagged } from "@/lib/confidence";
import { branchTitle } from "@/lib/base-branch";
import { INBOX_LABELS, inboxReason, type InboxItem, type InboxKind } from "@/lib/inbox";
import { AUTONOMY_LABELS, type ReviewSummary } from "@/lib/merge-decision";
import { repoName } from "@/lib/repo-name";
import { sourceLink } from "@/lib/sources/shapes";
import { stopLine, stopView } from "@/lib/stop";
import { cn } from "@/lib/utils";
import { useMe } from "./access";
import { isCloud } from "@/lib/execution";
import { jobEvidenceLine, prNumberOf, type BoardCard } from "./cards";
import { currentEvidence, EvidenceChecks } from "./evidence";
import { FullViewToggle, useEscapeToSidePanel, type FullView } from "./full-view";
import { InboxActions } from "./inbox-actions";
import { draftsOf, hasDraft, itemId, sendFromInbox, useInboxSends, type Sent } from "./inbox-sends";
import { jobsHref } from "./job-view";
import { NoMatch } from "./list-page";
import { DimensionRatings, TeamVerdicts } from "./merge-decision";
import { useRowKeys } from "./row-keys";
import { Screenshots } from "./screenshots";
import { ShortTime } from "./time";
import { useUnsaved } from "./unsaved";

export type Item = InboxItem<JobRow>;

/** The list's groups, in the order lib/inbox.ts sorts its items in. */
const GROUPS = [
  { label: "Blocking work", tone: "text-warning", kinds: ["question", "revert_failed", "stop_unconfirmed"] },
  { label: "To review", tone: "text-muted-foreground", kinds: ["handover"] },
  { label: "Failed", tone: "text-muted-foreground", kinds: ["failed"] },
] as const satisfies readonly { label: string; tone: string; kinds: readonly InboxKind[] }[];

const KIND: Record<InboxKind, string> = { ...INBOX_LABELS, handover: "Review" };

/** The page moves on to another item by itself, so a click meant for the last one's buttons does nothing on the next for this long. */
const SETTLE_MS = 500;

/** A link to an item, or to the list. Everything it needs is on the page, so it opens without asking the server. */
function ItemLink({ href, ...props }: ComponentProps<typeof Link> & { href: string }) {
  return (
    <Link
      {...props}
      href={href}
      scroll={false}
      prefetch={false}
      onNavigate={(event) => {
        event.preventDefault();
        window.history.pushState(null, "", href);
      }}
    />
  );
}

const who = (email: string, me: string) => (email === me ? "you" : email.split("@")[0]);

function Row({ item, href, open, cursor, onFocus, sent }: { item: Item; href: string; open: boolean; cursor: boolean; onFocus: () => void; sent: Sent | undefined }) {
  const { job, kind } = item;
  const me = useMe();
  return (
    <li className="border-b">
      <ItemLink
        href={href}
        data-row={job.key}
        onFocus={onFocus}
        aria-current={open ? "true" : undefined}
        className={cn(
          "relative flex flex-col gap-0.5 px-4 py-2.5 outline-none transition-colors duration-150 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          open ? "bg-accent" : cursor && "bg-accent/60",
          sent?.busy && "opacity-60",
        )}
      >
        {(open || cursor) && <span aria-hidden className={cn("absolute inset-y-0 left-0 w-0.5", cursor ? "bg-foreground" : "bg-muted-foreground")} />}
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate font-medium">{job.title}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            <ShortTime date={item.at} />
          </span>
        </span>
        <span className={cn("line-clamp-2 text-sm wrap-anywhere", sent?.error ? "text-destructive-foreground" : "text-muted-foreground")}>
          {sent?.busy ? (sent.busy.state === "done" ? "Done." : "Sent. Waiting for the runner…") : (sent?.error ?? inboxReason(item))}
        </span>
        <span className="truncate text-xs text-muted-foreground">{[KIND[kind], job.key, repoName(job.repo), job.person && who(job.person, me)].filter(Boolean).join(" · ")}</span>
      </ItemLink>
    </li>
  );
}

/** Why the item is here: what to read first, and what goes with it in small. */
function why({ kind, job, decision }: Item): { main: string; more?: ReactNode } {
  switch (kind) {
    case "question":
      return { main: job.question ?? job.stage_summary ?? "The agent is waiting on an answer." };
    case "failed": {
      const stop = stopView(job.stop, isCloud(job.execution));
      return { main: job.stage_summary ?? "The job failed without a summary.", more: stop?.kind === "stopping" && stopLine(stop) };
    }
    case "stop_unconfirmed":
      return {
        main: inboxReason({ kind, job, decision, at: job.updated_at }),
        more: "Open the run, then Open in T3, and stop the thread there if it still works; then dismiss this. Retry stop asks T3 to interrupt it again. The label can't retry the job until this is dismissed.",
      };
    case "revert_failed": {
      const watch = decision?.watch;
      const base = decision?.merged?.base ?? "main";
      return {
        main: `${branchTitle(base)} went red after the factory merged this, and the revert failed.`,
        more: watch && (
          <>
            {watch.failed.length > 0 && <span>Failed on {base}: {watch.failed.join(", ")}.</span>}
            {watch.reason && <span>Why the revert failed: {watch.reason}</span>}
            {watch.revertPr && (
              <a href={watch.revertPr} target="_blank" rel="noreferrer" className="w-fit underline underline-offset-2">
                Revert pull request
              </a>
            )}
          </>
        ),
      };
    }
    case "handover": {
      if (!decision) return { main: "The runner hasn't looked at this pull request yet." };
      if (decision.autonomy === "off") return { main: `Merging is off for ${repoName(job.repo)}, so every pull request waits for your review.` };
      if (decision.outcome === "merge") return { main: "The factory would merge this. Under trial it never merges on its own." };
      const [first, ...rest] = decision.reasons;
      return {
        main: first ?? "Ready for your review.",
        more: (
          <>
            {rest.length > 0 && (
              <ul className="list-disc pl-4">
                {rest.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            )}
            <span>{AUTONOMY_LABELS[decision.autonomy]} · approving overrules the agent&apos;s and the policy&apos;s reasons</span>
          </>
        ),
      };
    }
    default: {
      const never: never = kind;
      throw new Error(`unknown inbox kind ${String(never)}`);
    }
  }
}

type Loaded = { kind: "loading" } | { kind: "ready"; review: ReviewSummary | null } | { kind: "failed"; message: string };

/** The PR's files and Bugbot's findings, read on the server so the browser never calls GitHub; again when `version` changes. */
function useReview(job: JobRow, wanted: boolean, version: string) {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    fetch(`/api/jobs/${encodeURIComponent(job.key)}/review`, { signal: controller.signal })
      .then(async (res) => {
        const body = (await res.json().catch(() => ({}))) as { review?: ReviewSummary | null; error?: string };
        setLoaded(res.ok ? { kind: "ready", review: body.review ?? null } : { kind: "failed", message: body.error ?? `The panel answered ${res.status}.` });
      })
      .catch((error: unknown) => controller.signal.aborted || setLoaded({ kind: "failed", message: String(error) }));
    return () => controller.abort();
  }, [job.key, wanted, version]);
  return loaded;
}

type Tone = "success" | "destructive" | "warning" | "muted";

const TONE: Record<Tone, string> = { success: "text-success", destructive: "text-destructive-foreground", warning: "text-warning", muted: "" };

/** One fact in a line, with the rest folded under it. What isn't fine starts open. */
function Fold({ label, tone = "muted", summary, children }: { label: string; tone?: Tone; summary: ReactNode; children?: ReactNode }) {
  const line = (
    <>
      <span className="w-20 shrink-0 font-medium">{label}</span>
      <span className={cn("min-w-0 flex-1 wrap-anywhere", TONE[tone])}>{summary}</span>
    </>
  );
  if (!children) return <div className="flex gap-2 px-3 py-2 text-sm">{line}</div>;
  return (
    <details open={tone === "destructive" || tone === "warning"} className="group/fold text-sm">
      <summary className="flex cursor-pointer list-none gap-2 px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
        {line}
        <ChevronDownIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-open/fold:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="px-3 pb-3 text-muted-foreground sm:pl-25">{children}</div>
    </details>
  );
}

function bugbotLine(bugbot: ReviewSummary["bugbot"]): { text: string; tone: Tone } {
  switch (bugbot.state) {
    case "pending":
      return { text: "Hasn't finished its review", tone: "muted" };
    case "failed":
      return { text: "Didn't complete its review", tone: "warning" };
    case "reviewed": {
      const open = [
        bugbot.high && `${bugbot.high} high`,
        bugbot.medium && `${bugbot.medium} medium`,
        bugbot.low && `${bugbot.low} low`,
      ].filter(Boolean);
      const resolved = bugbot.resolved ? ` · ${bugbot.resolved} resolved` : "";
      if (open.length === 0) return { text: `No open findings${resolved}`, tone: "success" };
      return { text: `${open.join(", ")} unresolved${resolved}`, tone: bugbot.high || bugbot.medium ? "destructive" : "warning" };
    }
    default: {
      const never: never = bugbot.state;
      throw new Error(`unknown Bugbot state ${String(never)}`);
    }
  }
}

function ReviewFolds({ loaded, prUrl }: { loaded: Loaded; prUrl: string }) {
  if (loaded.kind === "loading") {
    return (
      <>
        <Fold label="Bugbot" summary={<Skeleton className="h-4 w-32" />} />
        <Fold label="Files" summary={<Skeleton className="h-4 w-24" />} />
      </>
    );
  }
  if (loaded.kind === "failed") {
    return (
      <Fold label="Files" tone="warning" summary="Could not be read">
        {loaded.message}
      </Fold>
    );
  }
  const review = loaded.review;
  if (!review) return null;
  const bugbot = bugbotLine(review.bugbot);
  const added = review.files.reduce((sum, f) => sum + f.additions, 0);
  const removed = review.files.reduce((sum, f) => sum + f.deletions, 0);
  const files = `${prUrl}/files`;
  return (
    <>
      <Fold label="Bugbot" tone={bugbot.tone} summary={bugbot.text} />
      <Fold
        label="Files"
        summary={
          <span className="tabular-nums">
            {review.fileCount} changed, <span className="text-success">+{added}</span> <span className="text-destructive-foreground">−{removed}</span>
          </span>
        }
      >
        <p className="pb-1 text-xs">
          At <span className="font-mono">{review.headSha.slice(0, 7)}</span>
        </p>
        <ul className="flex flex-col">
          {review.files.map((f) => (
            <li key={f.path}>
              <a href={files} target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded-sm py-0.5 font-mono text-xs hover:bg-accent/60">
                <span className="min-w-0 flex-1 truncate" title={f.path}>
                  {f.path}
                </span>
                <span className="shrink-0 text-success tabular-nums">+{f.additions}</span>
                <span className="w-10 shrink-0 text-right text-destructive-foreground tabular-nums">−{f.deletions}</span>
              </a>
            </li>
          ))}
        </ul>
        {review.fileCount > review.files.length && (
          <a href={files} target="_blank" rel="noreferrer" className="text-xs underline underline-offset-2">
            and {review.fileCount - review.files.length} more on GitHub
          </a>
        )}
      </Fold>
    </>
  );
}

/** What to check before deciding, a line each. */
function Facts({ item: { job, kind, decision }, loaded }: { item: Item; loaded: Loaded | null }) {
  const evidence = kind === "handover" ? jobEvidenceLine(job) : null;
  const checks = evidence && currentEvidence(job);
  const assessment = parseAssessment(job.merge_assessment);
  const assumptions = assessment?.assumptions ?? [];
  // With merging off and the PR not read yet no head is known, so the two are held to one commit.
  const head = (loaded?.kind === "ready" && loaded.review?.headSha) || decision?.headSha || assessment?.team?.at(-1)?.sha;
  const teamPassed = teamReasons(job.agent_team, assessment?.team, head ?? "").length === 0;
  if (!evidence && !assessment && !(loaded && job.pr_url)) return null;
  return (
    <div className="divide-y rounded-lg border">
      {evidence && (
        <Fold label="Checks" tone={evidence.tone} summary={evidence.text}>
          {checks && <EvidenceChecks summary={checks} />}
        </Fold>
      )}
      {assessment && (
        <Fold label="Agent" tone={assessment.confidence.confident ? "success" : "destructive"} summary={assessment.confidence.confident ? "Confident" : "Not confident"}>
          <p className="whitespace-pre-wrap wrap-anywhere">
            {assessment.confidence.confident ? "It built what the issue asked for and showed that it works." : (assessment.confidence.reason ?? "No reason given.")}
          </p>
        </Fold>
      )}
      {assessment?.dimensions && (
        <Fold label="Ratings" tone={flagged(assessment.dimensions).some((d) => d.rating === "concern") ? "destructive" : undefined} summary={dimensionsSummary(assessment.dimensions)}>
          <DimensionRatings dimensions={assessment.dimensions} />
        </Fold>
      )}
      {assessment && job.agent_team && (
        <Fold label="Team" tone={teamPassed ? "success" : "destructive"} summary={teamPassed ? "The reviewer and the tester passed it" : "The reviewer and the tester haven't both passed the latest commit on the models picked"}>
          <TeamVerdicts verdicts={assessment.team} />
        </Fold>
      )}
      {loaded && job.pr_url && <ReviewFolds loaded={loaded} prUrl={job.pr_url} />}
      {(assessment?.notes || assumptions.length > 0) && (
        <Fold label="Notes" summary={assumptions.length === 0 ? "From the agent" : assumptions.length === 1 ? "1 assumption" : `${assumptions.length} assumptions`}>
          <div className="flex flex-col gap-2 wrap-anywhere">
            {assessment?.notes && <p className="whitespace-pre-wrap">{assessment.notes}</p>}
            {assumptions.length > 0 && (
              <ul className="list-disc pl-4">
                {assumptions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            )}
          </div>
        </Fold>
      )}
    </div>
  );
}

const META_LINK = "inline-flex items-center gap-1 underline underline-offset-2 hover:text-foreground";

type Places = { at: number; of: number; previous: string | null; next: string | null };

function Detail({
  item,
  card,
  fullView,
  places,
  backHref,
  sent,
  onSent,
}: {
  item: Item;
  card: BoardCard | undefined;
  fullView: FullView;
  /** Where it is in the list; null when the filters leave it out. */
  places: Places;
  backHref: string;
  sent: Sent | undefined;
  onSent: () => void;
}) {
  const { job, kind, decision } = item;
  const me = useMe();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  useEscapeToSidePanel(fullView);
  const id = itemId(item);
  const link = sourceLink(job);
  const wantsReview = kind !== "question" && job.pr_url !== null;
  // A refused merge often means the head moved, so what it shows is read again.
  const loaded = useReview(job, wantsReview, [job.stage_event_id, decision?.headSha, sent?.error].join());
  const review = loaded.kind === "ready" ? loaded.review : null;
  const assessment = parseAssessment(job.merge_assessment);
  const { main, more } = why(item);
  const number = prNumberOf(job.pr_url);
  const width = cn(fullView.full && "mx-auto w-full max-w-3xl");
  return (
    <aside aria-label={`${job.key} details`} className={cn("flex min-h-0 min-w-0 flex-col bg-card", !fullView.full && "lg:border-l")}>
      <PaneTop
        label={
          <>
            {KIND[kind]}
            {places.at >= 0 && ` · ${places.at + 1} of ${places.of}`}
          </>
        }
        backHref={backHref}
        className={width}
      >
        <Step label="Previous" href={places.previous}>
          <ChevronUpIcon />
        </Step>
        <Step label="Next" href={places.next}>
          <ChevronDownIcon />
        </Step>
        <span className="max-lg:hidden">
          <FullViewToggle {...fullView} />
        </span>
      </PaneTop>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn("flex flex-col gap-4 px-4.5 pt-1 pb-5", width)}>
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold wrap-anywhere">{job.title}</h2>
            <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted-foreground">
              <span className="font-mono text-xs leading-5">{job.key}</span>
              <span>{repoName(job.repo)}</span>
              {job.person && <span title={`Assigned to ${job.person}`}>{who(job.person, me)}</span>}
              {card?.latest && (
                <Link href={jobsHref("list", card.latest.session_id)} scroll={false} className={META_LINK}>
                  Run
                </Link>
              )}
              <a href={link.href} target="_blank" rel="noreferrer" className={META_LINK}>
                {link.label}
                <ExternalLinkIcon aria-hidden className="size-3.5" />
              </a>
              {job.pr_url && (
                <a href={job.pr_url} target="_blank" rel="noreferrer" className={META_LINK}>
                  Pull request{number && ` #${number}`}
                  <ExternalLinkIcon aria-hidden className="size-3.5" />
                </a>
              )}
            </p>
          </div>
          <section aria-label="Why it's here" className="flex flex-col gap-1.5">
            <p className="text-base leading-relaxed whitespace-pre-wrap wrap-anywhere">{main}</p>
            {more && <div className="flex flex-col gap-1 text-sm text-muted-foreground wrap-anywhere">{more}</div>}
          </section>
          <Facts item={item} loaded={wantsReview ? loaded : null} />
          {assessment?.screenshots?.length ? (
            <section aria-label="Screenshots">
              <Screenshots job={job} assessment={assessment} />
            </section>
          ) : null}
        </div>
      </div>
      <div data-bottom-bar="tall" inert={!settled} className="shrink-0 border-t">
        <div className={cn("px-4.5 py-3", width)}>
          <InboxActions
            job={job}
            kind={kind}
            decision={decision}
            headSha={review?.headSha ?? null}
            files={review?.files.map((f) => f.path) ?? []}
            reviewReady={!wantsReview || loaded.kind !== "loading"}
            drafts={draftsOf(id)}
            sender={{ busy: sent?.busy ?? null, error: sent?.error ?? null, run: (...args) => sendFromInbox({ id, label: `${job.key} · ${job.title}` }, onSent, ...args) }}
          />
        </div>
      </div>
    </aside>
  );
}

/** The pane's first line: the way back to the list where the pane covers it, and what is open. */
function PaneTop({ label, backHref, className, children }: { label: ReactNode; backHref: string; className?: string; children?: ReactNode }) {
  return (
    <div className={cn("flex shrink-0 items-center gap-0.5 px-2.5 pt-2.5 pb-1", className)}>
      <Button render={<ItemLink href={backHref} />} variant="ghost" size="icon-sm" aria-label="Back to the list" className="lg:hidden">
        <ArrowLeftIcon />
      </Button>
      <span className="min-w-0 flex-1 truncate px-2 text-xs text-muted-foreground tabular-nums">{label}</span>
      {children}
    </div>
  );
}

function Step({ label, href, children }: { label: string; href: string | null; children: ReactNode }) {
  return href ? (
    <Button render={<ItemLink href={href} />} variant="ghost" size="icon-sm" aria-label={label}>
      {children}
    </Button>
  ) : (
    <Button disabled variant="ghost" size="icon-sm" aria-label={label}>
      {children}
    </Button>
  );
}

const Nothing = ({ title, children }: { title: string; children: ReactNode }) => (
  <Empty>
    <EmptyHeader>
      <EmptyTitle>{title}</EmptyTitle>
      <EmptyDescription>{children}</EmptyDescription>
    </EmptyHeader>
  </Empty>
);

const NOTHING_WAITS = "Nothing needs you right now";
const LANDS_HERE = "Questions, pull requests to review and failures land here.";

/** Everything waiting on a person: the list on the left, what to know and do about one item on the right. */
export function Inbox({
  items,
  shown,
  cards,
  fullView,
  wide,
  onShowAll,
}: {
  /** All that wait on the viewer. A link opens any of them, whatever the list is narrowed to. */
  items: readonly Item[];
  /** Those the search and the filters leave. */
  shown: readonly Item[];
  cards: readonly BoardCard[];
  /** Whether the open item fills the page instead of sitting beside the list. */
  fullView: FullView;
  /** Whether the list and an item fit side by side. */
  wide: boolean;
  onShowAll: () => void;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const asked = searchParams.get("job");
  const sends = useInboxSends();
  const listRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(asked);

  const isBusy = (item: Item) => Boolean(sends.get(itemId(item))?.busy);
  // Side by side, the first item opens by itself and stays open: a new one on top mustn't take its place under the reader.
  const [pinned, setPinned] = useState<string | null>(null);
  const first = asked || !wide ? undefined : (shown.find((i) => i.job.key === pinned) ?? shown.find((i) => !isBusy(i)));
  if (first && first.job.key !== pinned) setPinned(first.job.key);
  const open = asked ? items.find((i) => i.job.key === asked) : first;
  const full = fullView.full && open !== undefined;

  const hrefFor = (key: string | null) => {
    const params = new URLSearchParams(searchParams);
    if (key) params.set("job", key);
    else {
      params.delete("job");
      params.delete("full");
    }
    const query = params.toString();
    return query ? `${pathname}?${query}` : pathname;
  };

  // In full view the list is hidden and Esc goes back to the side panel, which the detail handles.
  useRowKeys(listRef, { cursor, setCursor, hrefOf: hrefFor, closeHref: asked && !wide ? hrefFor(null) : null, enabled: !full });
  useUnsaved("your reply",() => items.some((i) => i !== open && !isBusy(i) && hasDraft(itemId(i))));

  /** On to the next item that still waits, once `from` was sent, unless something else was opened meanwhile. */
  const goOn = (from: Item) => {
    const at = shown.findIndex((i) => i.job.key === from.job.key);
    const next = [...shown.slice(at + 1), ...shown.slice(0, Math.max(at, 0))].find((i) => i.job.key !== from.job.key && !isBusy(i));
    setPinned(null);
    setCursor(next?.job.key ?? null);
    window.history.replaceState(null, "", hrefFor(next?.job.key ?? null));
  };
  // The page may have changed while the panel recorded the action.
  const latest = useRef<{ open: string | undefined; goOn: typeof goOn } | null>(null);
  useEffect(() => {
    latest.current = { open: open && itemId(open), goOn };
    return () => {
      latest.current = null;
    };
  });

  if (items.length === 0 && !asked) {
    return (
      <div className="flex min-h-0 flex-1 overflow-y-auto p-5">
        <Nothing title={NOTHING_WAITS}>{LANDS_HERE}</Nothing>
      </div>
    );
  }

  const at = open ? shown.findIndex((i) => i.job.key === open.job.key) : -1;
  const hrefAt = (index: number) => (shown[index] ? hrefFor(shown[index].job.key) : null);
  const places = { at, of: shown.length, previous: at > 0 ? hrefAt(at - 1) : null, next: hrefAt(at + 1) };

  const pane = open ? (
    <Detail
      key={itemId(open)}
      item={open}
      card={cards.find((c) => c.id === open.job.key)}
      fullView={{ ...fullView, full }}
      places={places}
      backHref={hrefFor(null)}
      sent={sends.get(itemId(open))}
      onSent={() => latest.current?.open === itemId(open) && latest.current.goOn(open)}
    />
  ) : (
    <aside aria-label="Details" className="flex min-h-0 min-w-0 flex-col bg-card lg:border-l">
      {asked && <PaneTop label={null} backHref={hrefFor(null)} className="lg:hidden" />}
      {asked ? (
        // A link to it may be older than what became of it, so it says so rather than opening another one in its place.
        <Nothing title={`${asked} isn't waiting on you`}>
          {places.next ? (
            <ItemLink href={places.next} className="underline underline-offset-2">
              Open the first one that is
            </ItemLink>
          ) : (
            "It was handled, or it is with someone else now."
          )}
        </Nothing>
      ) : (
        shown.length > 0 && <Nothing title={NOTHING_WAITS}>{LANDS_HERE}</Nothing>
      )}
    </aside>
  );

  return (
    <div className={cn("grid min-h-0 flex-1 grid-cols-1", !full && "lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]")}>
      {!full && (
        // Below lg the page is the list or the open item. The classes cover the first paint, before the width is known.
        <div ref={listRef} className={cn("min-h-0 min-w-0 overflow-y-auto", asked && "max-lg:hidden")}>
          {shown.length === 0 && items.length > 0 && <NoMatch onReset={onShowAll}>No item matches.</NoMatch>}
          {GROUPS.map(({ label, tone, kinds }) => {
            const group = shown.filter((i) => (kinds as readonly InboxKind[]).includes(i.kind));
            if (group.length === 0) return null;
            return (
              <section key={label} aria-label={label}>
                <h2 className={cn("flex gap-2 border-b bg-muted/72 px-4 py-1.5 text-xs font-medium", tone)}>
                  {label}
                  <span className="tabular-nums">{group.length}</span>
                </h2>
                <ul>
                  {group.map((item) => (
                    <Row
                      key={itemId(item)}
                      item={item}
                      href={hrefFor(item.job.key)}
                      open={item === open}
                      cursor={cursor === item.job.key}
                      onFocus={() => setCursor(item.job.key)}
                      sent={sends.get(itemId(item))}
                    />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      {(asked || wide) && <div className={cn("contents", !asked && "max-lg:hidden")}>{pane}</div>}
    </div>
  );
}
