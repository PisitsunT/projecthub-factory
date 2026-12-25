import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { agents, events, jobs, runs } from "../../db/schema";
import type { FactoryEvent } from "../events";
import { parseBranch } from "../factory";
import { writable, type Db } from "./scope";

type Reader = Pick<Db, "select">;

/** The job an event says it is about: by its key, or by the attempt branch a session starts on. */
function namedJob(e: FactoryEvent): string | undefined {
  if (e.kind === "session_start") return parseBranch(e.branch)?.key;
  return e.kind === "stage" || e.kind === "evidence" || e.kind === "screenshot" ? e.jobKey : undefined;
}

/** Ids an event gives its subagents, which may belong to a session other than the one it names. */
function namedAgents(e: FactoryEvent): string[] {
  if (e.kind === "agent_start") return [e.toolUseId];
  if (e.kind === "agent_launched") return [e.toolUseId, e.agentId];
  if (e.kind === "agent_stop") return [e.agentId];
  return e.kind === "usage" ? (e.agents ?? []).flatMap((a) => [a.agentId, ...(a.toolUseId ? [a.toolUseId] : [])]) : [];
}

/**
 * Why machine `me` may not report an event: it is about a job the machine may not change, by the job
 * it names, its session, a subagent's session or the report its image belongs to. Undefined when it
 * may. A session or key of no job is anyone's, such as one started by hand.
 */
export async function foreignReport(db: Reader, me: string, e: FactoryEvent): Promise<string | undefined> {
  const sessions = [e.sessionId];
  const ids = namedAgents(e);
  if (ids.length > 0) {
    const owners = await db.select({ session: agents.session_id }).from(agents).where(or(inArray(agents.tool_use_id, ids), inArray(agents.agent_id, ids)));
    sessions.push(...owners.map((o) => o.session));
  }
  const named = namedJob(e);
  const keys = named ? [named] : [];
  const ofRuns = await db.select({ key: runs.job_key }).from(runs).where(and(inArray(runs.session_id, sessions), isNotNull(runs.job_key)));
  keys.push(...ofRuns.map((r) => r.key!));
  if (e.kind === "screenshot") {
    const [other] = await db.select({ id: events.event_id }).from(events).where(and(eq(events.event_id, e.stageEventId), ne(sql`coalesce(${events.job_key}, '')`, e.jobKey)));
    if (other) return "the image names another job's report";
  }
  const [foreign] = await db
    .select({ key: jobs.key })
    .from(jobs)
    .where(and(or(inArray(jobs.session_id, sessions), keys.length > 0 ? inArray(jobs.key, keys) : undefined), sql`not ${writable(me)}`))
    .limit(1);
  return foreign && "the job is another machine's";
}
