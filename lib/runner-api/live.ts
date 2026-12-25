import { createRealtime } from "@neon/realtime/server";
import { drizzleAdapter } from "@neon/realtime-drizzle";
import type { SealedLiveQuery } from "@neon/realtime/client";
import { asc, eq, getTableColumns, isNull } from "drizzle-orm";
import { intents, jobs, type IntentRow, type JobRow } from "../../db/schema";
import type { Ctx } from "./scope";

export type LiveQueries = { url: string; intents: SealedLiveQuery<Pick<IntentRow, "id" | "created_at">>; jobs: SealedLiveQuery<JobRow> };

const connect = (secret: string) => createRealtime({ secret, db: new URL(process.env.DATABASE_URL!).pathname.slice(1), adapter: drizzleAdapter() });
let realtime: ReturnType<typeof connect> | undefined;

/**
 * What a runner may watch, sealed for it: the jobs it holds, and that an intent is open. It reads the
 * intents in its reach with `intents.open`, so the query says nothing about them. The runner renews
 * both before they expire, which a revoked key no longer can. Null without Realtime; the runner's
 * timer then does the work.
 */
export async function liveQueries({ db, me }: Ctx): Promise<LiveQueries | null> {
  const secret = process.env.NEON_REALTIME_SECRET;
  const url = process.env.NEON_REALTIME_URL ?? process.env.NEXT_PUBLIC_NEON_REALTIME_URL;
  if (!secret || !url) return null;
  realtime ??= connect(secret);
  const [open, held] = await Promise.all([
    realtime.seal({ query: db.select({ id: intents.id, created_at: intents.created_at }).from(intents).where(isNull(intents.handled_at)).orderBy(asc(intents.created_at)) }),
    realtime.seal({ query: db.select(getTableColumns(jobs)).from(jobs).where(eq(jobs.machine_id, me)) }),
  ]);
  return { url, intents: open, jobs: held };
}
