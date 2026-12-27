import { execFileSync } from "node:child_process";
import { gte } from "drizzle-orm";
import { compare, MIN_FINISHED } from "../lib/playbook-compare";
import { launchVersion, type ReadPlaybook } from "../lib/playbook-version";
import { summarize, type OutcomeRow } from "../lib/outcomes";
import { playbooksVersion } from "../lib/sandbox";
import { TASK_KINDS, type TaskKind } from "../lib/task-kinds";

// Read-only: bun scripts/playbook-watch.ts [--days 90]
// For each kind of work, lists the playbook versions its jobs ran under, oldest first, with the
// commit that made each and whether the jobs ended worse than under the version before. It names
// the commit to revert when they did; it reverts nothing and opens no pull request.

process.loadEnvFile(".env.local");

const { db } = await import("../db/client");
const { jobs } = await import("../db/schema");

const args = process.argv.slice(2);
const days = args.includes("--days") ? Number(args[args.indexOf("--days") + 1]) : 90;
if (!Number.isFinite(days) || days <= 0) throw new Error("--days takes a positive number");

const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

type Commit = { sha: string; subject: string; versions: Map<string, TaskKind | null> };

/** Every commit that changed playbooks/, and the version each made of the playbooks, per kind. */
function commitVersions(): Commit[] {
  const log = git("log", "--format=%H%x09%s", "--", "playbooks").trim().split("\n").filter(Boolean);
  return log.map((line) => {
    const [sha, ...subject] = line.split("\t");
    const read: ReadPlaybook = (path) => git("show", `${sha}:playbooks/${path}`);
    const versions = new Map<string, TaskKind | null>();
    try {
      const factory = playbooksVersion(read);
      for (const kind of [null, ...TASK_KINDS]) {
        try {
          versions.set(launchVersion(factory, kind, read), kind);
          versions.set(launchVersion(factory, kind, read, true), kind);
        } catch {
          // The kind's playbook, or the agent team's, did not exist at this commit.
        }
      }
    } catch {
      // A factory playbook file did not exist at this commit.
    }
    return { sha: sha!, subject: subject.join("\t"), versions };
  });
}

const since = new Date(Date.now() - days * 86_400_000);
const claimed = await db.select().from(jobs).where(gte(jobs.claimed_at, since));
const rows = claimed.filter((job) => job.playbook_version !== null);
const commits = commitVersions();
const commitOf = (version: string) => commits.find((c) => c.versions.has(version));

console.log(`Jobs claimed in the last ${days} days: ${claimed.length}; ${rows.length} recorded the playbook version they ran under.`);
if (rows.length === 0) console.log("Jobs launched before the version was recorded have none, so there is nothing to compare yet.");

// A team's version hashes another playbook too, so it is only compared with another team's.
const groups = [null, ...TASK_KINDS].flatMap((kind) => [false, true].map((team) => ({ kind, team })));
for (const { kind, team } of groups) {
  const ofKind = rows.filter((job) => (job.kind ?? null) === kind && Boolean(job.agent_team) === team);
  const versions = [...new Set(ofKind.map((job) => job.playbook_version!))].sort(
    (a, b) => Math.min(...ofKind.filter((j) => j.playbook_version === a).map((j) => +j.claimed_at)) - Math.min(...ofKind.filter((j) => j.playbook_version === b).map((j) => +j.claimed_at)),
  );
  if (versions.length === 0) continue;
  console.log(`\nKind: ${kind ?? "none"}${team ? ", agent team" : ""}`);
  let previous: ReturnType<typeof summarize> | null = null;
  let previousVersion = "";
  for (const version of versions) {
    const group: OutcomeRow[] = ofKind.filter((job) => job.playbook_version === version).map((job) => ({ ...job, cost: 0 }));
    const summary = summarize(group);
    const commit = commitOf(version);
    const first = new Date(Math.min(...group.map((job) => +job.claimed_at))).toISOString().slice(0, 10);
    const bad = summary.counts.failed + summary.counts.reverted;
    console.log(`  ${version}  from ${first}  ${group.length} jobs, ${bad} failed or reverted  ${commit ? `${commit.sha.slice(0, 7)} ${commit.subject}` : "no commit of playbooks/ makes this version (a sandbox image from another checkout?)"}`);
    if (previous) {
      const result = compare(previous, summary);
      console.log(`    against ${previousVersion}: ${result.verdict}. ${result.reason}`);
      if (result.verdict === "worse" && commit) console.log(`    To undo it: git revert ${commit.sha.slice(0, 7)}, as a pull request for the owner to review.`);
    }
    previous = summary;
    previousVersion = version;
  }
}
console.log(`\nA version is compared with the one before it only when each side has ${MIN_FINISHED} finished jobs.`);
process.exit(0);
