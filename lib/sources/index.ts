import type { JobRow } from "../../db/schema";
import { loadConfig } from "../config";
import { board } from "./board";
import { linear } from "./linear";
import { isRegisteredSource, jobId, SOURCE_SHAPES, type SourceShape } from "./shapes";
import type { Job, JobSource, LabelGroupSpec, SourceAdapter } from "./types";

export { jobId } from "./shapes";
// For the runner's API (lib/runner-api) and the runner's end of it (runner/sources.ts).
export { boardRuntime, createBoardAdapter, localizeTaskImages } from "./board";
export { ATTACHMENTS_DIR } from "./images";
export { linearRuntime, linearStore } from "./linear";

// The runner, the panel and the ingest function reach a source only through its adapter, by the
// job's `source`. Adding a source is an adapter and a shape here; nothing outside lib/sources changes.

export const SOURCES: { [S in JobSource]: SourceAdapter<S> } = { board, linear };

export const sourceFor = <S extends JobSource>(source: S): SourceAdapter<S> => {
  const adapter = SOURCES[source];
  if (!adapter) throw new Error(`no source adapter for ${source}`);
  return adapter;
};

export const isJobSource = (name: string): name is JobSource => Object.hasOwn(SOURCES, name);

/**
 * The sources this runner takes work from, for what it does across them: claiming, stop checks,
 * label sync. Linear is one of them only when the runner's config has a linearApiKey; jobs it
 * filed before still parse. It reads the runner's config, so only a runner may call it.
 */
export const allSources = (): SourceAdapter<JobSource>[] => {
  const on = Object.values(SOURCES) as SourceAdapter<JobSource>[];
  return loadConfig().linearApiKey ? on : on.filter((s) => s.source !== "linear");
};

/** Where the panel files new jobs and uploads their images. */
const PANEL_SOURCE: JobSource = "board";
export const panelSource = () => sourceFor(PANEL_SOURCE);

/** Adds the label groups each source that keeps labels is missing, from the panel. */
export async function syncPanelLabels(groups: readonly LabelGroupSpec[]) {
  const synced = await Promise.all((Object.values(SOURCES) as SourceAdapter<JobSource>[]).flatMap((s) => (s.panelSyncLabelGroups ? [s.panelSyncLabelGroups(groups)] : [])));
  return { created: synced.flatMap((s) => s.created), problems: synced.flatMap((s) => s.problems) };
}

/**
 * Adds a source beside the shipped ones. Only regressions call it, with a fake source that proves
 * the runner needs nothing source-specific; a real source is added to SOURCES and SOURCE_SHAPES.
 */
export function registerSource(shape: SourceShape, adapter: Omit<SourceAdapter<JobSource>, "source"> & { source: string }) {
  if (isRegisteredSource(adapter.source)) throw new Error(`source ${adapter.source} is registered already`);
  Object.assign(SOURCE_SHAPES, { [adapter.source]: shape });
  Object.assign(SOURCES, { [adapter.source]: adapter });
}

export function parseJob(row: JobRow): Job {
  if (!isJobSource(row.source)) throw new Error(`jobs row ${row.id} has unknown source ${row.source}`);
  const shapes = SOURCE_SHAPES[row.source];
  const id = jobId(row.source, row.external_id);
  if (row.id !== id) throw new Error(`jobs row ${row.id} should have id ${id}`);
  return {
    ...row,
    id,
    writeback: shapes.writeback.parse(row.writeback),
    source_state: shapes.sourceState.parse(row.source_state),
  };
}

export const parseJobs = (rows: readonly JobRow[]) => rows.map(parseJob);
