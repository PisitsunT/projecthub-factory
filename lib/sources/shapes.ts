import { z } from "zod";

export type SourceShape = { label: string; writeback: z.ZodType; sourceState: z.ZodType };

const labelGroupSchema = z.object({ name: z.string(), group: z.string() });

const linear = {
  label: "Linear",
  writeback: z.object({ kind: z.literal("linear"), issueId: z.string().min(1) }),
  sourceState: z.object({
    state: z.string().nullable(),
    labels: z.array(z.string()),
    /** The labels that sit in a Linear label group, with the group's name; rows stored before groups were read have none. */
    labelGroups: z.array(labelGroupSchema).default([]),
    /** Every comment the factory posted on the issue; anything else on it is a human. */
    factoryCommentIds: z.array(z.string()).default([]),
  }),
};

const board = {
  label: "Board",
  writeback: z.object({ kind: z.literal("board"), taskId: z.string().min(1) }),
  sourceState: z.object({
    /** Whether this attempt's claim was written on the task; each claim resets it. */
    announced: z.boolean(),
    overrides: z.object({ harness: z.array(z.string()), runsOn: z.array(z.string()), repository: z.array(z.string()) }),
    /** The GitHub issue the task came from, whose images the runner downloads; rows stored before it was kept have none. */
    issue_url: z.string().nullable().default(null),
  }),
};

const SHIPPED = { board, linear } satisfies Record<string, SourceShape>;

/** The sources the factory ships. Regressions register a fake one beside them (registerSource in ./index). */
export type JobSource = keyof typeof SHIPPED;

export const SOURCE_SHAPES: { [S in JobSource]: (typeof SHIPPED)[S] } = SHIPPED;

export const isRegisteredSource = (name: string): name is JobSource => Object.hasOwn(SOURCE_SHAPES, name);

export type WritebackOf<S extends JobSource> = z.infer<(typeof SOURCE_SHAPES)[S]["writeback"]>;
export type SourceStateOf<S extends JobSource> = z.output<(typeof SOURCE_SHAPES)[S]["sourceState"]>;
export type SourceStateDraftOf<S extends JobSource> = z.input<(typeof SOURCE_SHAPES)[S]["sourceState"]>;

export type JobId<S extends JobSource = JobSource> = `${S}:${string}`;

export const jobId = <S extends JobSource>(source: S, externalId: string): JobId<S> => `${source}:${externalId}`;

export function parseJobId(value: string): { id: JobId; source: JobSource; externalId: string } {
  const colon = value.indexOf(":");
  const source = value.slice(0, colon);
  if (colon < 1 || !isRegisteredSource(source)) throw new Error(`not a job id: ${value}`);
  return { id: value as JobId, source, externalId: value.slice(colon + 1) };
}

/** A Board task's page is the panel's own, so its link stays on whatever domain the panel is open at. */
export const sourceLink = (job: { source: JobSource; url: string }) => ({
  label: SOURCE_SHAPES[job.source].label,
  href: job.source === "board" ? new URL(job.url).pathname : job.url,
});
