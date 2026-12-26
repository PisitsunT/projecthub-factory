export type JobView = "board" | "list";

/** The last view the owner picked, so `/` without `?view` opens it. */
export const JOB_VIEW_COOKIE = "jobs_view";

export const parseJobView = (raw: unknown): JobView | undefined => (raw === "board" || raw === "list" ? raw : undefined);

/** Whether the jobs page was last left showing only the viewer's own. */
export const MINE_COOKIE = "jobs_mine";

/** The same for the inbox, kept apart: it opens on everyone's, which is what the rail counts. */
export const INBOX_MINE_COOKIE = "inbox_mine";

export const parseMine = (raw: unknown) => raw === "1";

/** Theirs to see through: they have it, or they filed it and nobody has it. */
export const isMine = (me: string, of: { person: string | null; createdBy: string | null }) => (of.person ?? of.createdBy) === me;

/** Whether a search finds it by title, key or pull request number. */
export const matches = (search: string, of: { title: string; key: string | null; pr?: number | null }) =>
  [of.title, of.key, of.pr && `#${of.pr}`].filter(Boolean).join(" ").toLowerCase().includes(search.trim().toLowerCase());

/**
 * The jobs page in `view`, with the run open on the right when there is one. `archived` shows the
 * archive, always as a list, and leaves the view out so the remembered one comes back after it.
 */
export const jobsHref = (view: JobView, run?: string, archived = false) =>
  `/?${new URLSearchParams({ ...(!archived && { view }), ...(run && { run }), ...(archived && { archived: "1" }) })}`;

/** The jobs page with a Board task open on the right. `added` says it was just filed there. */
export const taskHref = (view: JobView, key: string, { archived = false, added = false } = {}) =>
  `/?${new URLSearchParams({ ...(!archived && { view }), task: key, ...(archived && { archived: "1" }), ...(added && { added: "1" }) })}`;

/** The jobs page with the New job form open on the right. */
export const newJobHref = (view: JobView) => `/?${new URLSearchParams({ view, new: "1" })}`;
