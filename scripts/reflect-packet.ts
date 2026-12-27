import { writeFileSync } from "node:fs";
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { packet, problemsOf, type ReflectItem } from "../lib/reflect";

// Read-only: bun scripts/reflect-packet.ts [--days 7] [--out FILE]
// Writes the Markdown packet of jobs that went wrong for playbooks/reflect.md to read. Pass --out
// a path outside the repository; without it the packet goes to stdout. Reads the database
// .env.local names and writes nothing to it.

process.loadEnvFile(".env.local");

const { db } = await import("../db/client");
const { events, jobEvidence, jobs } = await import("../db/schema");

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const days = Number(option("--days") ?? 7);
if (!Number.isFinite(days) || days <= 0) throw new Error("--days takes a positive number");
const out = option("--out");
if (args.includes("--out") && !out) throw new Error("--out takes a file path");

const since = new Date(Date.now() - days * 86_400_000);
const claimed = await db.select().from(jobs).where(gte(jobs.claimed_at, since));
const wrong = claimed.filter((job) => problemsOf(job).length > 0);
const keys = wrong.map((job) => job.key);

const stageRows = keys.length === 0 ? [] : await db.select().from(events).where(and(inArray(events.job_key, keys), eq(events.kind, "stage"))).orderBy(asc(events.at), asc(events.event_id));
const evidenceRows = keys.length === 0 ? [] : await db.select().from(jobEvidence).where(inArray(jobEvidence.job_key, keys)).orderBy(asc(jobEvidence.recorded_at));

const items: ReflectItem[] = wrong.map((job) => ({
  job,
  stages: stageRows.filter((row) => row.job_key === job.key).map((row) => ({ at: row.at, payload: row.payload })),
  evidence: evidenceRows.filter((row) => row.job_key === job.key),
}));

const text = packet({ days, claimedJobs: claimed.length, items, generatedAt: new Date() });
if (out) {
  writeFileSync(out, text);
  console.log(`${items.length} of ${claimed.length} jobs went wrong; packet written to ${out}`);
} else {
  console.log(text);
}
process.exit(0);
