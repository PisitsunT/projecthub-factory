"use client";

import { XIcon } from "lucide-react";
import Link from "next/link";
import { useId, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

// What the Projects, Team, Repositories and Machines pages share: a searched list, and what is picked in it open beside it.
// The Jobs page has the same bar.

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The list and the open pane side by side; on a narrow screen the pane takes the whole page. */
export function ListPage({ open, bar, list, pane }: { open: boolean; bar?: ReactNode; list: ReactNode; pane: ReactNode }) {
  return (
    <div className={cn("grid min-h-0 flex-1 grid-cols-1", open && "lg:grid-cols-[minmax(0,1fr)_440px] xl:grid-cols-[minmax(0,1fr)_520px]")}>
      <div className={cn("flex min-h-0 min-w-0 flex-col", open && "max-lg:hidden")}>
        {bar}
        {list}
      </div>
      {pane}
    </div>
  );
}

type Filter<K extends string> = { key: K; label: string; count: number };

export function ListBar<K extends string>({
  search,
  onSearch,
  label,
  placeholder,
  filters,
  shown,
  onShown,
  children,
}: {
  search: string;
  onSearch: (search: string) => void;
  label: string;
  placeholder: string;
  filters: readonly Filter<K>[];
  shown: K;
  onShown: (key: K) => void;
  /** What else narrows the list down, after the filters. */
  children?: ReactNode;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
      <Input type="search" size="sm" className="min-w-0 flex-1 basis-56" value={search} onChange={(event) => onSearch(event.target.value)} placeholder={placeholder} aria-label={label} />
      {filters.length > 0 && (
        <div role="group" aria-label="Show" className="flex flex-wrap gap-1">
          {filters.map((f) => (
            <Button key={f.key} size="sm" variant={f.key === shown ? "secondary" : "ghost"} aria-pressed={f.key === shown} onClick={() => onShown(f.key)}>
              {f.label}
              <span className="text-xs text-muted-foreground tabular-nums">{f.count}</span>
            </Button>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}

/** One row, a link that opens it. `id` is what `useRowKeys` walks by. */
export function ListRow({ id, href, open, cursor, onFocus, children }: { id: string; href: string; open: boolean; cursor: boolean; onFocus: () => void; children: ReactNode }) {
  return (
    <li className="border-b">
      <Link
        href={href}
        scroll={false}
        data-row={id}
        onFocus={onFocus}
        aria-current={open ? "true" : undefined}
        className={cn(
          "relative flex h-9 items-center gap-3 px-4 outline-none transition-colors duration-150 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @3xl:px-5",
          open ? "bg-accent" : cursor && "bg-accent/60",
        )}
      >
        {cursor && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-foreground" />}
        {children}
      </Link>
    </li>
  );
}

export function NoMatch({ children, onReset }: { children: ReactNode; onReset: () => void }) {
  return (
    <p className="flex flex-wrap items-center gap-2 p-5 text-sm text-muted-foreground">
      {children}
      <Button size="sm" variant="outline" onClick={onReset}>
        Show all
      </Button>
    </p>
  );
}

export function Pane({ title, line, closeHref, children }: { title: string; line: ReactNode; closeHref: string; children: ReactNode }) {
  return (
    <aside aria-label={`${title} details`} className="flex min-h-0 min-w-0 flex-col overflow-y-auto bg-card lg:border-l">
      <div className="flex items-start gap-2 px-4.5 pt-4 pb-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold break-words">{title}</h2>
          <p className="text-sm break-words text-muted-foreground">{line}</p>
        </div>
        <Button render={<Link href={closeHref} scroll={false} />} variant="ghost" size="icon-sm" aria-label="Close">
          <XIcon />
        </Button>
      </div>
      {children}
    </aside>
  );
}

/** The padding of what is in a pane. */
export const PANE_BODY = "flex flex-col gap-4 px-4.5 py-4";

export function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h3 id={id} className="text-sm font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

export const Facts = ({ children }: { children: ReactNode }) => <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1.5 text-sm">{children}</dl>;

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}
