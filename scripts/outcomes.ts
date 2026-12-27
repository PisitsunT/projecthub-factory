import { gte, inArray } from "drizzle-orm";
import { pricingSchema } from "../lib/pricing";
import { OUTCOME_LABELS, OUTCOMES, groupSummaries, summarize, weekOf, type OutcomeRow, type Summary } from "../lib/outcomes";

// Read-only report of how factory jobs ended: bun scripts/outcomes.ts [--days 28] [--json]
// Reads the database .env.local names and writes nothing.

process.loadEnvFile(".env.local");

const { db } = await import("../db/client");
const { agents, jobs, runs } = await import("../db/schema");
const { knownCostUsd } = await import("../lib/pricing");

const args = process.argv.slice(2);
const flag = (name: string) => args.indexOf(name);
const days = flag("--days") >= 0 ? Number(args[flag("--days") + 1]) : 28;
if (!Number.isFinite(days) || days <= 0) throw new Error("--days takes a positive number");
const json = flag("--json") >= 0;
const overrides = pricingSchema.parse({});

const since = new Date(Date.now() - days * 86_400_000);
const jobRows = await db.select().from(jobs).where(gte(jobs.claimed_at, since));
const keys = jobRows.map((job) => job.key);
const runRows = keys.length === 0 ? [] : await db.select().from(runs).where(inArray(runs.job_key, keys));
const sessions = runRows.map((run) => run.session_id);
const agentRows = sessions.length === 0 ? [] : await db.select().from(agents).where(inArray(agents.session_id, sessions));

/** A job's spend over its runs and their agents; null when a row with tokens has no known price. */
function spendOf(key: string): number | null {
  let total = 0;
  for (const run of runRows.filter((r) => r.job_key === key)) {
    for (const row of [run, ...agentRows.filter((a) => a.session_id === run.session_id)]) {
      const usd = knownCostUsd(row, row.model, overrides);
      if (usd === undefined) return null;
      total += usd;
    }
  }
  return total;
}

const rows: OutcomeRow[] = jobRows.map((job) => ({ ...job, cost: spendOf(job.key) }));

const percent = (value: number | null) => (value === null ? "-" : `${Math.round(value * 100)}%`);
const usd = (value: number | null) => (value === null ? "-" : `$${value.toFixed(2)}`);

function line(name: string, s: Summary) {
  return {
    group: name,
    jobs: s.jobs,
    merged: s.counts.merged_auto + s.counts.merged_owner,
    auto: s.counts.merged_auto,
    reverted: s.counts.reverted,
    failed: s.counts.failed,
    open: s.counts.waiting + s.counts.awaiting_owner + s.counts.in_review + s.counts.in_progress,
    mergeRate: percent(s.mergeRate),
    revertRate: percent(s.revertRate),
    failRate: percent(s.failRate),
    retryRate: percent(s.retryRate),
    costPerMerged: usd(s.costPerMerged),
  };
}

const total = summarize(rows);
const byWeek = groupSummaries(rows, (row) => weekOf(row.claimed_at));
const byKind = groupSummaries(rows, (row) => row.kind ?? "none");
const byModel = groupSummaries(rows, (row) => row.model ?? "none");
const byVersion = groupSummaries(rows, (row) => row.playbook_version ?? "not recorded");

if (json) {
  console.log(JSON.stringify({ days, total, byWeek, byKind, byModel, byVersion }, null, 2));
} else {
  console.log(`Jobs claimed in the last ${days} days: ${total.jobs}\n`);
  console.table(OUTCOMES.map((o) => ({ outcome: OUTCOME_LABELS[o], jobs: total.counts[o] })));
  for (const [title, groups] of [["By week (claimed)", byWeek], ["By kind", byKind], ["By model", byModel], ["By playbook version (bun scripts/playbook-watch.ts compares them)", byVersion]] as const) {
    console.log(`\n${title}`);
    console.table([...groups.map(([name, s]) => line(name, s)), line("all", total)]);
  }
  const { recommendedMergeBad: rm, recommendedHandoverMerged: rh } = total;
  console.log(`\nAgent said merge, finished: ${rm.of}, ended reverted or failed: ${rm.bad}`);
  console.log(`Agent said handover, finished: ${rh.of}, ended merged anyway: ${rh.merged}`);
  if (total.unpriced > 0) console.log(`${total.unpriced} jobs have a model with no known price; cost per merged is hidden where that holds.`);
}
process.exit(0);
