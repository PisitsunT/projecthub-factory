import { createHash } from "node:crypto";
import { and, asc, eq, gte, ne, notInArray, or } from "drizzle-orm";
import { z } from "zod";
import { repoSettings, tasks } from "../../db/schema";
import { createBoardAdapter } from "../sources";
import { PRUNE_EVERY_DAYS, PRUNE_TAG, pruneDraft } from "../test-prune";
import { taggedFor } from "./board";
import { repoInReach, type Ctx } from "./scope";

export const pruneInput = z.strictObject({ everyDays: z.number().positive().default(PRUNE_EVERY_DAYS), at: z.date() });

/** The same repo and period give the same id, so two machines whose timers meet file one task. UUID-shaped, like the form's ids. */
export function pruneTaskId(repo: string, everyMs: number, at: Date) {
  const h = createHash("sha256").update(`test-prune:${repo.toLowerCase()}:${everyMs}:${Math.floor(at.getTime() / everyMs)}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Files the test-pruning task of every repo in the machine's reach that is due one. A repo waits
 * while its last one is open, however long that takes, and then until `everyDays` after it was
 * filed, whether it was done, failed or was canceled.
 */
export async function filePrunes({ db, me }: Ctx, { everyDays, at }: z.output<typeof pruneInput>): Promise<{ filed: string[]; errors: string[] }> {
  const everyMs = everyDays * 86_400_000;
  const repos = await db
    .select({ repo: repoSettings.repo, mode: repoSettings.test_prune })
    .from(repoSettings)
    .where(and(eq(repoSettings.enabled, true), ne(repoSettings.test_prune, "off"), repoInReach(me)))
    .orderBy(asc(repoSettings.repo));
  const filed: string[] = [];
  const errors: string[] = [];
  for (const { repo, mode } of repos) {
    if (mode === "off") continue;
    // One repo that can't be filed for must not hold back the others.
    try {
      const [blocking] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(await taggedFor(db, repo, PRUNE_TAG), or(notInArray(tasks.status, ["done", "failed", "canceled"]), gte(tasks.created_at, new Date(at.getTime() - everyMs)))))
        .limit(1);
      if (blocking) continue;
      filed.push((await createBoardAdapter(async () => db).file!(pruneDraft(pruneTaskId(repo, everyMs, at), repo, mode))).key);
    } catch (error) {
      errors.push(`${repo}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { filed, errors };
}
