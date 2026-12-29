import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { jobs, machines } from "../../db/schema";
import { ciFileInput } from "../ci-intake";
import { claimConflict } from "../conflicts";
import { heartbeatSchema, inventorySchema, reportedHarnesses, uninstallAsked } from "../machine";
import { readPrefsOf } from "../person-settings";
import type { PersonPrefs } from "../personal-registry";
import { registerRepos } from "../repositories";
import { claimReplies } from "../resume";
import { readSettings } from "../settings";
import { linearStore } from "../sources";
import { SourceGoneError } from "../sources/types";
import * as board from "./board";
import { fileCiFailure } from "./ci";
import { claimDrafts, claimInput, readyTasks } from "./claim";
import { decode, encode } from "./codec";
import * as intents from "./intents";
import * as job from "./jobs";
import { liveQueries } from "./live";
import { filePrunes, pruneInput } from "./prune";
import * as repos from "./repos";
import * as runs from "./runs";
import { Refusal, visible, type Ctx, type Db } from "./scope";

// Everything a runner may ask of the factory's database, by name. There is no way to send a query:
// each operation says what it takes, and reaches only what lib/runner-api/scope.ts lets the machine
// reach. `me` is the machine the key belongs to; nothing the runner sends names one.

type Op<I extends z.ZodType, O> = { input: I; run: (ctx: Ctx, input: z.output<I>) => Promise<O> };
const op = <I extends z.ZodType, O>(input: I, run: Op<I, O>["run"]): Op<I, O> => ({ input, run });

const nothing = z.undefined().or(z.null());
const strings = z.array(z.string());
const text = z.string();

export const RUNNER_OPS = {
  // The machine itself.
  /** What scripts/connect-machine.ts checks a key with, and learns where to report to; null when the panel isn't told. */
  "machine.hello": op(nothing, async ({ me }) => {
    const base = process.env.NEON_FUNCTION_INGEST_BASE_URL;
    return { machine: me, ingestUrl: base ? `${base.replace(/\/+$/, "")}/ingest` : null };
  }),
  "machine.heartbeat": op(z.strictObject({ name: text, heartbeat: heartbeatSchema, at: z.date() }), async ({ db, me }, { name, heartbeat, at }) => {
    const seen = { name, last_seen_at: at, heartbeat };
    const [row] = await db
      .insert(machines)
      .values({ id: me, ...seen })
      .onConflictDoUpdate({ target: machines.id, set: seen })
      .returning({ uninstall_asked_at: machines.uninstall_asked_at });
    return { uninstall: uninstallAsked(row!, Date.now()) };
  }),
  /** Its runner removed its service and stops now. */
  "machine.uninstalled": op(z.strictObject({ at: z.date() }), async ({ db, me }, { at }) => {
    await db.update(machines).set({ uninstall_asked_at: null, uninstalled_at: at }).where(eq(machines.id, me));
  }),
  "machine.inventory": op(z.strictObject({ inventory: inventorySchema, at: z.date() }), async ({ db, me }, { inventory, at }) => {
    const updated = await db.update(machines).set({ inventory, inventory_at: at }).where(eq(machines.id, me)).returning({ id: machines.id });
    return updated.length > 0;
  }),
  /** How many jobs at once the Machines page gives it; null leaves it to the runner's config. */
  "machine.maxJobs": op(nothing, async ({ db, me }) => (await db.select({ max: machines.max_jobs }).from(machines).where(eq(machines.id, me)))[0]?.max ?? null),
  /** The harnesses any machine reports, which a label or a person's choice may name. */
  "machines.harnesses": op(nothing, async ({ db }) => reportedHarnesses(await db.select({ last_seen_at: machines.last_seen_at, inventory: machines.inventory }).from(machines), Date.now())),
  "live.queries": op(nothing, liveQueries),

  // What the panel saved.
  "settings.read": op(nothing, ({ db }) => readSettings(db)),
  /** Only of people who have a job in reach. */
  "prefs.of": op(strings, async ({ db, me }, people): Promise<[string, PersonPrefs][]> => {
    if (people.length === 0) return [];
    const theirs = await db.selectDistinct({ person: jobs.person }).from(jobs).where(and(inArray(jobs.person, people), visible(me)));
    return [...(await readPrefsOf(db, theirs.map((r) => r.person!)))];
  }),

  // Repositories.
  "repos.read": op(nothing, repos.readRepos),
  "repos.register": op(z.strictObject({ repos: strings, by: text }), ({ db }, input) => registerRepos(db, input.repos, input.by, new Date())),
  "repos.onboarding": op(repos.onboardingInput, repos.changeOnboarding),
  "repos.secretsSet": op(repos.secretsInput, repos.saveSecretNames),
  "repos.secretsUnset": op(repos.secretsInput, repos.dropSecretNames),
  /** What a machine without the GitHub App's key works on GitHub with. */
  "github.token": op(z.strictObject({ repo: text }), repos.githubToken),
  /** Files the task a failing base branch becomes, or says why not (lib/ci-intake.ts). */
  "ci.file": op(ciFileInput, fileCiFailure),
  /** Files the test-pruning tasks that are due (lib/test-prune.ts). */
  "prune.file": op(pruneInput, filePrunes),
  "issues.repos": op(nothing, repos.issueRepos),
  "issues.reconcile": op(repos.issuesInput, repos.importIssues),

  // Jobs.
  "jobs.find": op(job.findInput, job.findJobs),
  "jobs.patch": op(job.patchInput, job.patchJob),
  "jobs.working": op(nothing, job.workingJobs),
  "jobs.inFlight": op(nothing, job.jobsInFlight),
  "jobs.states": op(nothing, job.jobStates),
  "jobs.claim": op(claimInput, claimDrafts),
  "jobs.toLaunch": op(nothing, job.launchable),
  "jobs.claimLaunch": op(job.claimLaunchInput, job.claimLaunch),
  "jobs.leaseSlot": op(job.leaseSlotInput, job.leaseSlot),
  "jobs.advanceStop": op(job.advanceStopInput, job.advanceStop),
  "jobs.claimConflict": op(z.strictObject({ id: job.id, head: text }), async (ctx, { id, head }) => claimConflict(ctx.db, (await job.heldJob(ctx, id)).id, head)),
  "jobs.claimReplies": op(z.strictObject({ id: job.id, replyIds: strings.min(1), answer: text, at: z.date(), relaunch: text.optional() }), async (ctx, { id, replyIds, answer, at, relaunch }) =>
    claimReplies(ctx.db, (await job.heldJob(ctx, id)).id, replyIds, answer, at, relaunch),
  ),
  "jobs.claimFix": op(job.fixInput, job.claimFix),
  "jobs.releaseFix": op(z.strictObject({ id: job.id, head: text }), job.releaseFix),
  "jobs.claimFeedback": op(job.feedbackInput, job.claimFeedback),
  "jobs.releaseFeedback": op(z.strictObject({ id: job.id, feedback: text }), job.releaseFeedback),
  "jobs.audit": op(z.strictObject({ id: job.id, row: job.auditInput }), async (ctx, { id, row }) => {
    if (!(await job.readJob(ctx, id))) throw new Refusal(`This machine can't read job ${id}.`);
    await job.writeAudit(ctx.db, id, row);
  }),
  "jobs.evidence": op(z.strictObject({ key: text, attempt: z.number().int() }), (ctx, { key, attempt }) => runs.evidenceOf(ctx, key, attempt)),
  "sandboxes.owned": op(strings, ({ db }, ids) => job.ownedSandboxes(db, ids)),
  "slots.leased": op(strings, ({ db }, slots) => job.leasedSlots(db, slots)),
  // Orphans are nobody's, so any machine may release them, but never a lease that is still being taken.
  "slots.releaseOrphans": op(z.strictObject({ at: z.date() }), ({ db }, { at }) => job.releaseOrphanLeases(db, new Date(Math.min(at.getTime(), Date.now())))),

  // Runs, which say what a job spent.
  "runs.recent": op(z.strictObject({ keys: strings.optional() }), (ctx, { keys }) => runs.recentRuns(ctx, keys)),
  "runs.agents": op(text, runs.agentsOf),
  "runs.codex": op(text, runs.codexRuns),
  "runs.unclaimed": op(nothing, runs.unclaimedRuns),

  // The Board, and what the Linear adapter keeps on a job.
  "board.ready": op(nothing, readyTasks),
  "board.tell": op(board.tellInput, board.tellBoard),
  "board.writeBack": op(board.writeBackInput, board.writeBackTask),
  "board.replies": op(board.jobInput, board.taskReplies),
  "board.tags": op(job.id, board.taskTags),
  "board.stops": op(z.array(job.id), board.taskStops),
  "board.stop": op(text, board.taskStop),
  "board.image": op(board.imageInput, board.taskImage),
  "linear.comment": op(z.strictObject({ id: job.id, comment: text }), async (ctx, { id, comment }) => linearStore(ctx.db).comment(await job.heldJob(ctx, id), comment)),
  "linear.state": op(z.strictObject({ id: job.id, state: text, at: z.date().optional() }), async (ctx, { id, state, at }) => linearStore(ctx.db).state(await job.heldJob(ctx, id), state, at)),

  // What webhooks and the panel ask for.
  "intents.open": op(nothing, intents.openIntents),
  "intents.lease": op(text, intents.leaseIntent),
  "intents.finish": op(intents.finishInput, intents.finishIntent),
  "intents.receipt": op(text, intents.receiptIntent),
  "intents.recordReceipt": op(z.strictObject({ id: text, result: text.max(2000) }), (ctx, { id, result }) => intents.recordReceipt(ctx, id, result)),
  "intents.closeBroadcast": op(text, intents.closeBroadcast),
  "intents.expirePairings": op(nothing, intents.expirePairings),
  "intents.reviewedJob": op(intents.reviewedInput, intents.reviewedJob),
};

export type RunnerOps = typeof RUNNER_OPS;
export type OpName = keyof RunnerOps;
export type InputOf<N extends OpName> = z.input<RunnerOps[N]["input"]>;
export type OutputOf<N extends OpName> = Awaited<ReturnType<RunnerOps[N]["run"]>>;

export type Answer = { status: number; body: string };
const refused = (status: number, error: string, code?: string): Answer => ({ status, body: encode({ error, ...(code && { code }) }) });

/** Answers one operation for a machine whose key was already checked. */
export async function serve(db: Db, me: string, name: string, body: string): Promise<Answer> {
  if (!Object.hasOwn(RUNNER_OPS, name)) return refused(404, `The panel has no operation ${name}. Update it and the runner to the same version.`);
  const { input, run } = RUNNER_OPS[name as OpName] as Op<z.ZodType, unknown>;
  let sent: unknown;
  try {
    sent = body === "" ? undefined : decode(body);
  } catch {
    return refused(400, `${name}: the request is not JSON.`);
  }
  const parsed = input.safeParse(sent);
  if (!parsed.success) return refused(400, `${name}: ${z.prettifyError(parsed.error)}`.slice(0, 500));
  try {
    return { status: 200, body: encode(await run({ db, me }, parsed.data)) };
  } catch (error) {
    if (error instanceof Refusal) return refused(409, error.message);
    // The runner tells a taken slot from a failure by Postgres's own code.
    if (job.uniqueViolation(error)) return refused(409, `${name}: already taken`, "23505");
    // A task deleted from the Board: the runner gives its write-back up instead of retrying.
    if (error instanceof SourceGoneError) return refused(409, error.message, "gone");
    console.error(`runner api ${name} for ${me}:`, error);
    return refused(500, `${name} failed in the panel; its log says why.`);
  }
}
