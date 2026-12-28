import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { jobs, repoSettings, tasks } from "../../db/schema";
import { canReclaimSql, stoppingSql } from "../binding";
import { isJobKey } from "../factory";
import { jobLimit } from "../machine-jobs";
import { lockClaims, mayRun } from "../machine-owner";
import { createBoardAdapter } from "../sources";
import { jobId, type JobSource } from "../sources/shapes";
import type { JobDraft } from "../sources/types";
import { IN_FLIGHT } from "../stages";
import { runnable, type Ctx } from "./scope";

const draft = z.custom<JobDraft>((v) => {
  const d = v as JobDraft | null;
  return typeof d === "object" && d !== null && typeof d.externalId === "string" && typeof d.title === "string" && typeof d.url === "string" && isJobKey(d.key);
});
export const claimInput = z.strictObject({
  /** What the sources offered, in order, each with the repo its labels route it to. */
  ready: z.array(z.strictObject({ source: z.custom<JobSource>((v) => typeof v === "string"), draft, target: z.string().min(1) })).max(1000),
  /** The repos this machine can launch in, whose waiting jobs count against its room. */
  targets: z.array(z.string()),
  /** From the runner's config; the Machines page's number wins over it. */
  maxInFlight: z.number().int(),
});

/** The Board's ready tasks the machine may run. The runner reads them here and the claim again, so it can't claim a task by describing it. */
export async function readyTasks({ db, me }: Ctx) {
  const mine = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.status, "ready"), mayRun(me, sql`${tasks.assignee}`, sql`${tasks.machine_id}`, sql`${tasks.project}`)));
  if (mine.length === 0) return [];
  const ids = new Set(mine.map((t) => t.id));
  return (await createBoardAdapter(() => db).ready()).filter((d) => ids.has(d.externalId));
}

/**
 * Claims ready work the machine has room for. The row insert is the claim; the advisory lock
 * serializes claimers, and whoever changes who may run what.
 */
export async function claimDrafts(ctx: Ctx, { ready, targets, maxInFlight }: z.output<typeof claimInput>): Promise<{ claimed: string[]; inFlight: number }> {
  const { me } = ctx;
  return ctx.db.transaction(async (tx) => {
    await lockClaims(tx);
    const [counted] = await tx
      .select({ count: sql<number>`count(*)::int`, limit: jobLimit(me, maxInFlight) })
      .from(jobs)
      .where(
        or(
          and(eq(jobs.machine_id, me), or(inArray(jobs.stage, [...IN_FLIGHT]), stoppingSql)),
          and(isNull(jobs.machine_id), eq(jobs.stage, "queued"), inArray(jobs.repo, targets), runnable(me)),
        ),
      );
    let inFlight = counted!.count;
    const claimed: string[] = [];
    const onBoard = new Map(ready.some((r) => r.source === "board") ? (await readyTasks({ ...ctx, db: tx as unknown as Ctx["db"] })).map((d) => [d.externalId, d] as const) : []);
    const known = await tx.select({ repo: repoSettings.repo, project: repoSettings.project_id }).from(repoSettings);
    const asked = new Map<string, boolean>();
    const runsHere = async ({ person, machineId: pinned }: JobDraft, repo: string) => {
      const project = known.find((r) => r.repo === repo)?.project ?? null;
      const key = JSON.stringify([person ?? null, pinned ?? null, project]);
      if (!asked.has(key)) {
        const { rows } = await tx.execute<{ ok: boolean }>(sql`select ${mayRun(me, sql`${person ?? null}::text`, sql`${pinned ?? null}::text`, sql`${project}::text`)} as ok`);
        asked.set(key, rows[0]!.ok === true);
      }
      return asked.get(key)!;
    };
    for (const { source, draft: offered, target } of ready) {
      if (inFlight >= counted!.limit) break;
      // A Board task is what the Board says it is; only another source's work is the runner's to describe.
      const draft: JobDraft | undefined = source === "board" ? onBoard.get(offered.externalId) : offered;
      if (!draft || !(await runsHere(draft, target))) continue;
      const now = new Date();
      const fields = {
        title: draft.title,
        url: draft.url,
        description: draft.description,
        repo: target,
        target_machine_id: draft.machineId ?? null,
        kind: draft.kind ?? null,
        agent_team: draft.agentTeam ?? null,
        writeback: draft.writeback,
        claimed_at: now,
        updated_at: now,
      };
      const inserted = await tx
        .insert(jobs)
        .values({
          ...fields,
          id: jobId(source, draft.externalId),
          source,
          external_id: draft.externalId,
          key: draft.key,
          source_state: draft.sourceState,
          // Unused, but NOT NULL without a default until migration 0034 has run.
          budget_usd: 5,
        })
        // A failed job that got its label back is retried as a fresh attempt on a new branch.
        .onConflictDoUpdate({
          target: jobs.id,
          set: {
            ...fields,
            attempt: sql`${jobs.attempt} + 1`,
            previous_failure: sql`${jobs.stage_summary}`,
            stage: "queued",
            stage_at: null,
            stage_summary: null,
            question: null,
            pr_url: null,
            stage_event_id: null,
            synced_event_id: null,
            t3_thread_id: null,
            machine_id: null,
            provider: null,
            model: null,
            execution: null,
            ticket_overrides: null,
            quiet_minutes: null,
            session_id: null,
            nudged_at: null,
            nudged_stage: null,
            conflict_head: null,
            fix_rounds: [],
            resume_context: null,
            stop_sent_to: null,
            stop_event_id: null,
            stop: null,
            answered_at: null,
            answer: null,
            merge_assessment: null,
            merge_decision: null,
            source_state: sql`${jobs.source_state} || excluded.source_state`,
          },
          // No new attempt while a launch is pending or a stop is owed; see lib/binding.ts.
          setWhere: and(canReclaimSql, runnable(me)),
        })
        .returning({ key: jobs.key });
      if (inserted.length === 0) continue;
      inFlight++;
      claimed.push(draft.key);
    }
    return { claimed, inFlight };
  });
}
