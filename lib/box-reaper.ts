import { BOX_LABEL, type BoxApi, type BoxInfo } from "./box-api";

// Runner only. A paused box still bills for its disk until it is deleted, and a runner that stopped
// between making a box and recording it leaves one nobody owns. The reaper deletes the factory's boxes
// no job holds.

/** A box younger than this is never reaped: its job may not have recorded it yet. */
export const REAP_GRACE_MS = 20 * 60_000;

/** The boxes to delete: ours by label, held by no job, and old enough that a job would have recorded them. */
export function strayBoxes(boxes: readonly BoxInfo[], held: ReadonlySet<string>, now: number, graceMs = REAP_GRACE_MS) {
  return boxes.filter((box) => box.labels.includes(BOX_LABEL) && !held.has(box.id) && box.createdAtMs !== null && now - box.createdAtMs > graceMs);
}

export type ReapResult = { deleted: string[]; failed: { id: string; reason: string }[]; unaged: string[] };

/** Deletes the stray boxes. A failure on one does not stop the rest. `unaged` are unheld boxes whose age is unknown, left alone. */
export async function reapBoxes(api: BoxApi, held: ReadonlySet<string>, now = Date.now(), graceMs = REAP_GRACE_MS): Promise<ReapResult> {
  const boxes = await api.list(BOX_LABEL);
  const result: ReapResult = { deleted: [], failed: [], unaged: boxes.filter((b) => !held.has(b.id) && b.createdAtMs === null).map((b) => b.id) };
  for (const box of strayBoxes(boxes, held, now, graceMs)) {
    try {
      await api.delete(box.id);
      result.deleted.push(box.id);
    } catch (error) {
      result.failed.push({ id: box.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
