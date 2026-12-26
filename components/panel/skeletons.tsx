import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { GROUP_META, GROUPS } from "./board-columns";
import type { PanelView } from "./live-panel";
import { PanelFooter, PanelHeader } from "./panel-header";

/** A page while its data streams in: the real header and footer, and a skeleton of the page in between. */
export function PageSkeleton({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <PanelHeader title={title} />
      <div aria-busy="true" aria-label={`Loading ${title.toLowerCase()}`} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {children}
      </div>
      <PanelFooter status="connecting" />
    </>
  );
}

function StatsSkeleton() {
  return (
    <div className="grid grid-cols-5 gap-px border-b bg-border">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex flex-col gap-2 bg-background px-4 py-3">
          <Skeleton className="h-3 w-16" />
          <Skeleton className="h-6 w-10" />
          <Skeleton className="h-3 w-24" />
        </div>
      ))}
    </div>
  );
}

function CardSkeleton() {
  return (
    <div className="flex flex-col gap-2 rounded-lg border bg-card p-2.5">
      <Skeleton className="h-4 w-4/5" />
      <Skeleton className="h-3 w-2/5" />
    </div>
  );
}

/** The search and the filters over the jobs page and the inbox. */
const BarSkeleton = () => (
  <div className="flex shrink-0 gap-2 border-b px-4 py-2">
    <Skeleton className="h-7 flex-1" />
    <Skeleton className="h-7 w-48 max-sm:w-24" />
  </div>
);

/** The board's real columns, each with a card or two still loading. */
export function BoardSkeleton() {
  return (
    <>
      <BarSkeleton />
      <div className="grid min-h-0 flex-1 grid-cols-1 divide-x overflow-hidden md:grid-cols-4">
        {GROUPS.map((group, i) => (
          <section key={group} className={cn("flex h-full min-w-0 flex-col", group !== "needs" && "max-md:hidden")}>
            <div className="flex h-9 shrink-0 items-center gap-2 border-b bg-muted/72 px-3 font-medium">{GROUP_META[group].label}</div>
            <div className="flex flex-col gap-1.5 p-2">
              {Array.from({ length: i % 3 === 0 ? 2 : 1 }, (_, j) => (
                <CardSkeleton key={j} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

/** Rows of a list, for the inbox, other activity and the machines page. */
export function RowsSkeleton({ rows = 6, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("flex flex-col divide-y", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-3 md:px-5">
          <Skeleton className="size-2 shrink-0 rounded-full" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Skeleton className={cn("h-4", i % 2 ? "w-1/2" : "w-2/3")} />
            <Skeleton className="h-3 w-1/3" />
          </div>
          <Skeleton className="h-3 w-12 shrink-0" />
        </div>
      ))}
    </div>
  );
}

/** Labelled sections of fields, for the settings page. */
export function FormSkeleton({ sections = 3 }: { sections?: number }) {
  return (
    <div className="flex flex-col gap-8 p-4 md:p-6">
      {Array.from({ length: sections }, (_, i) => (
        <div key={i} className="flex flex-col gap-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-72 max-w-full" />
          <Skeleton className="h-9 w-full max-w-md" />
          <Skeleton className="h-9 w-full max-w-md" />
        </div>
      ))}
    </div>
  );
}

const PANEL_TITLES: Record<PanelView, string> = { inbox: "Inbox", jobs: "Jobs", activity: "Other activity" };

/** The inbox, jobs and other-activity pages while their feeds load. */
export function PanelPageSkeleton({ view }: { view: PanelView }) {
  return (
    <PageSkeleton title={PANEL_TITLES[view]}>
      {view === "jobs" ? (
        <BoardSkeleton />
      ) : view === "inbox" ? (
        <>
          <BarSkeleton />
          <RowsSkeleton className="border-b" />
        </>
      ) : (
        <>
          <StatsSkeleton />
          <RowsSkeleton />
        </>
      )}
    </PageSkeleton>
  );
}

/** The side panel while a run's or a task's own feeds load; `controls` keep full view and close working meanwhile. */
export function DetailSkeleton({ label, controls }: { label: string; controls?: ReactNode }) {
  return (
    <div aria-busy="true" aria-label={label}className="flex min-h-0 flex-col gap-6 border-l bg-card px-4.5 py-4">
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-3 w-40" />
          {controls && <span className="flex shrink-0 items-center gap-0.5">{controls}</span>}
        </div>
        <Skeleton className="h-5 w-4/5" />
        <div className="flex gap-2">
          <Skeleton className="h-5 w-20" />
          <Skeleton className="h-5 w-16" />
          <Skeleton className="h-5 w-24" />
        </div>
      </div>
      {[4, 3, 5].map((rows, i) => (
        <div key={i} className="flex flex-col gap-2">
          <Skeleton className="h-4 w-24" />
          {Array.from({ length: rows }, (_, j) => (
            <Skeleton key={j} className={cn("h-3", j % 2 ? "w-3/4" : "w-full")} />
          ))}
        </div>
      ))}
    </div>
  );
}
