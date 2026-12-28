import "./test-guard";
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";
import { fakeModal } from "./fake-modal";
import type { BoxApi, BoxExecResult, BoxInfo, BoxSpec } from "../lib/box-api";

const { db } = await import("../db/client");
const { auditLog, jobs } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { BOX_LABEL, BoxApiError } = await import("../lib/box-api");
const { BOX_BUNDLES } = await import("../lib/box-setup");
const { REAP_GRACE_MS } = await import("../lib/box-reaper");
const { boxRef, BOX_RUN_DIR } = await import("../lib/box-job");
const { hosts } = await import("../lib/host");
const { modal } = await import("../lib/modal-host");
const { config, deliverStops, threads } = await import("../runner/ops");
const { boxesInFlight, hibernateIdle, reapBoxStrays, retireSandbox, sandboxesInFlight, teardownFinished } = await import("../runner/lifecycle");
const { launchInBoxes, launchQueued, recoverPending } = await import("../runner/launch");
const { overrideRuntime } = await import("../runner/overrides");
const { GitHubError } = await import("../lib/github/app");
const { boxRuntime } = await import("../runner/box");
const { sandboxRuntime } = await import("../runner/sandbox");

modal.api = fakeModal;

// An in-memory Upstash Box: files per box, commands answered by what each one asks for.
type FakeBox = { info: BoxInfo; env: Record<string, string>; files: Map<string, string>; commands: string[]; deleted: boolean };
const boxes = new Map<string, FakeBox>();
let made = 0;
let failClone = false;
const alive = true;

const fakeApi: BoxApi = {
  async create(spec: BoxSpec) {
    const id = `bx-${++made}`;
    const info: BoxInfo = { id, status: "idle", labels: spec.labels, createdAtMs: Date.now() };
    boxes.set(id, { info, env: spec.env ?? {}, files: new Map(), commands: [], deleted: false });
    return info;
  },
  async get(id) {
    const box = boxes.get(id);
    return box && !box.deleted ? box.info : null;
  },
  async list(label) {
    return [...boxes.values()].filter((b) => !b.deleted && b.info.labels.includes(label)).map((b) => b.info);
  },
  async exec(id, argv): Promise<BoxExecResult> {
    const box = boxes.get(id);
    if (!box || box.deleted) throw new BoxApiError("no such box", 404);
    const script = argv[2] ?? "";
    box.commands.push(script);
    const ok = (output = ""): BoxExecResult => ({ output, error: "", exitCode: 0 });
    if (script.includes("$HOME")) return ok("/home/boxuser");
    if (script.includes("command -v gh")) return ok("/usr/local/bin/gh\n");
    if (failClone && script.includes("git clone")) return { output: "", error: "fatal: repository not found", exitCode: 128 };
    if (script.includes("& echo $!")) box.files.set(`${BOX_RUN_DIR}/pid`, "4242\n");
    if (script.includes("kill -0")) return alive ? ok() : { output: "", error: "", exitCode: 1 };
    const probe = script.match(/'test' '-e' '([^']*)'/);
    if (probe) return box.files.has(probe[1]!) ? ok() : { output: "", error: "", exitCode: 1 };
    if (script.includes("rm -f")) for (const name of ["exit", "out.json", "interrupted"]) box.files.delete(`${BOX_RUN_DIR}/${name}`);
    if (script.startsWith("'sh' '-c' 'touch ") && script.includes("interrupted")) box.files.set(`${BOX_RUN_DIR}/interrupted`, "");
    return ok();
  },
  async writeFile(id, path, content) {
    const box = boxes.get(id);
    if (!box || box.deleted) throw new BoxApiError("no such box", 404);
    box.files.set(path, content);
  },
  async readFile(id, path) {
    const box = boxes.get(id);
    return box && !box.deleted ? (box.files.get(path) ?? null) : null;
  },
  async delete(id) {
    const box = boxes.get(id);
    if (box) box.deleted = true;
  },
};

const events: { event: string; detail: Record<string, unknown> }[] = [];
let minted = 0;
Object.assign(boxRuntime, {
  api: () => fakeApi,
  apiKey: () => "test-key",
  bundles: async () => Object.fromEntries(BOX_BUNDLES.map((b) => [b, `// ${b}`])),
  playbooks: () => ({ "factory.md": "the playbook" }),
});
Object.assign(sandboxRuntime, {
  claudeToken: () => "sk-ant-oat-test",
  githubToken: async () => `ghs_fake_${++minted}`,
  log: (event: string, detail: Record<string, unknown>) => void events.push({ event, detail }),
});

const stamp = Date.now() % 1_000_000;
const key = (name: string) => `BX${name}-${stamp}`;
const ids: string[] = [];
const row = async (k: string) => (await db.select().from(jobs).where(eq(jobs.key, k)))[0]!;
const hourAgo = new Date(Date.now() - 3_600_000);

async function insert(name: string, over: Partial<typeof jobs.$inferInsert>) {
  const k = key(name);
  ids.push(`box-regress-${k}`);
  await db.insert(jobs).values(linearJob(`box-regress-${k}`, k, { machine_id: TEST_MACHINE_ID, stage_at: hourAgo, ...over }));
  return k;
}

/** A box that exists already, with a run's pid in it when `started`. */
async function existingBox(started: boolean, ageMs = 0) {
  const info = await fakeApi.create({ labels: [BOX_LABEL] });
  const box = boxes.get(info.id)!;
  box.info.createdAtMs = Date.now() - ageMs;
  if (started) box.files.set(`${BOX_RUN_DIR}/pid`, "4242\n");
  return { id: info.id, ref: boxRef(info.id), box };
}

const machine = { id: TEST_MACHINE_ID, repos: ["ski043/factory-demo"], maxInFlight: 1000 };
const harness = { provider: "claudeAgent", model: "claude-sonnet-5-5" };
const entry = (k: string) => ({ key: k, sandbox_id: null, attempt: 1, source: "linear" as const, source_state: { state: null, labels: [], labelGroups: [], factoryCommentIds: [] }, repo: "ski043/factory-demo", branch: `factory/${k}`, threadTitle: k, message: `Work ${k}`, harness, ticket: null });

try {
  // A launch: one box with the token as its env, the run started, and the job bound to the box.
  const A = await insert("A", { stage: "queued", machine_id: null });
  const [launched] = await launchInBoxes([entry(A)], machine);
  assert.deepEqual([launched!.key, launched!.threadId], [A, "box:bx-1"], JSON.stringify(launched));
  const a = await row(A);
  assert.deepEqual([a.execution, a.sandbox_id, a.t3_thread_id, a.codex_slot], ["box", "box:bx-1", "box:bx-1", null], "the box is the job's sandbox and its thread");
  const boxA = boxes.get("bx-1")!;
  assert.deepEqual(boxA.env, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-test" }, "only the subscription token is in the box's env");
  assert.ok(boxA.info.labels.includes(BOX_LABEL) && boxA.info.labels.includes(`job:${A}`), "labelled for the reaper and for a human");
  assert.equal(boxA.files.get(`${BOX_RUN_DIR}/prompt.txt`)?.startsWith(`Work ${A}`), true, "the run starts with the launch message");
  assert.match(boxA.files.get(`${BOX_RUN_DIR}/prompt.txt`)!, /\/home\/boxuser\/projecthub-factory\/playbooks\/factory\.md/, "and names the playbook where the box has it");
  assert.match(boxA.files.get(`${BOX_RUN_DIR}/run.sh`)!, /--model claude-sonnet-5-5 .*--max-budget-usd 5/);
  assert.equal(boxA.files.get("/home/boxuser/.config/projecthub-factory/github-token"), "ghs_fake_1");
  assert.ok(boxA.commands.every((c) => !c.includes("ghs_fake_1") && !c.includes("sk-ant-oat-test")), "no secret on any command line");
  assert.deepEqual(await threads.read(a.t3_thread_id, hosts.forJob(a)), { state: "running", status: "running", lastMessage: null }, "the thread reads through the box");

  // A box counts against factory.box, not against the Modal limit.
  const modalBefore = await sandboxesInFlight(TEST_MACHINE_ID);
  assert.ok((await boxesInFlight(TEST_MACHINE_ID)) >= 1);
  const held = await existingBox(true);
  // Its run is over, so a Modal sandbox in this state would be hibernated.
  held.box.files.set(`${BOX_RUN_DIR}/exit`, "0\n");
  held.box.files.set(`${BOX_RUN_DIR}/out.json`, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "0f3a9c1e-1111-4222-8333-444455556666" }));
  await insert("HELD", { stage: "pr", t3_thread_id: held.ref, sandbox_id: held.ref, execution: "box" });
  assert.equal(await sandboxesInFlight(TEST_MACHINE_ID), modalBefore, "a box takes no Modal room");

  // A setup that fails ends the box and puts the job back in the queue holding nothing.
  const B = await insert("B", { stage: "queued", machine_id: null });
  failClone = true;
  const [failed] = await launchInBoxes([entry(B)], machine);
  failClone = false;
  assert.equal(failed!.retry, "next pass", JSON.stringify(failed));
  assert.match(String(failed!.error), /box setup failed/);
  const b = await row(B);
  assert.deepEqual([b.stage, b.t3_thread_id, b.machine_id, b.sandbox_id], ["queued", null, null, null], "back to queued, holding nothing");
  assert.ok([...boxes.values()].filter((x) => x.info.labels.includes(`job:${B}`)).every((x) => x.deleted), "its box is deleted");

  // No room: a job waits queued, and no box is made.
  const C = await insert("C", { stage: "queued", machine_id: null });
  const limit = config.factory.box.maxParallel;
  config.factory.box.maxParallel = await boxesInFlight(TEST_MACHINE_ID);
  const madeBefore = made;
  try {
    assert.deepEqual(await launchInBoxes([entry(C)], machine), [], "no box beyond factory.box.maxParallel");
    assert.equal(made, madeBefore);
  } finally {
    config.factory.box.maxParallel = limit;
  }

  // A whole launch pass over repos with a .factory/factory.yaml: what the file says reaches the run and the job.
  const files: Record<string, string | Error> = {
    [`bx/full-${stamp}`]: "version: 1\nmodel: claude-only-here\ninstructions: Use pnpm.\nstages:\n  verifying:\n    quietMinutes: 90\n",
    [`bx/bad-${stamp}`]: "version: 1\nautonomy: auto\n",
    [`bx/down-${stamp}`]: new GitHubError("GitHub is down", 503),
    [`bx/model-${stamp}`]: "version: 1\nmodel: claude-gone\n",
  };
  const [full, bad, down, gone] = Object.keys(files) as [string, string, string, string];
  const reads: string[] = [];
  const notes: { key: string; body: string }[] = [];
  const realOverrides = { ...overrideRuntime };
  const realSandbox = { modalToken: sandboxRuntime.modalToken, driverOf: sandboxRuntime.driverOf };
  const realLimits = { maxInFlight: config.factory.maxInFlight, box: config.factory.box.maxParallel, repos: config.factory.repos };
  Object.assign(overrideRuntime, {
    registry: async () => Object.keys(files).map((repo) => ({ repo, enabled: true, base_branch: "develop", execution: "box", provider: null, model: null, onboarding_detail: null })),
    harnesses: async () => [{ id: "claudeAgent", name: "Claude", driver: "claudeAgent", enabled: true, models: [{ slug: "claude-sonnet-5-6", name: "Sonnet" }, { slug: "claude-only-here", name: "Named" }] }],
    definition: async (repo: string, base: string) => {
      reads.push(`${repo}@${base}`);
      const file = files[repo]!;
      if (file instanceof Error) throw file;
      return file;
    },
    localT3: () => false,
    note: async (job: { key: string }, _key: string, body: string) => void notes.push({ key: job.key, body }),
  });
  Object.assign(sandboxRuntime, { modalToken: () => null, driverOf: () => "claudeAgent" });
  Object.assign(config.factory, { maxInFlight: 1000, repos: [] });
  config.factory.box.maxParallel = 1000;
  const eventsBefore = events.length;
  try {
    const F1 = await insert("F1", { stage: "queued", machine_id: null, repo: full });
    const F2 = await insert("F2", { stage: "queued", machine_id: null, repo: full });
    const BAD = await insert("BAD", { stage: "queued", machine_id: null, repo: bad });
    const DOWN = await insert("DOWN", { stage: "queued", machine_id: null, repo: down });
    const GONE = await insert("GONE", { stage: "queued", machine_id: null, repo: gone });
    await launchQueued();
    const promptOf = async (k: string) => boxes.get((await row(k)).sandbox_id!.slice("box:".length))!.files.get(`${BOX_RUN_DIR}/prompt.txt`)!;
    const noted = (k: string) => notes.filter((n) => n.key === k).map((n) => n.body).join("\n");

    const f1 = await row(F1);
    assert.deepEqual([f1.execution, f1.model, f1.quiet_minutes, f1.base_branch], ["box", "claude-only-here", { verifying: 90 }, "develop"], "the file's model and quiet minutes are on the job");
    assert.match(await promptOf(F1), /## This repository's instructions[\s\S]*Use pnpm\./, "its instructions are in the launch message");
    assert.deepEqual((await row(F2)).quiet_minutes, { verifying: 90 });
    assert.deepEqual(reads.filter((r) => r.startsWith(full)), [`${full}@develop`], "read once a pass, from the base branch");
    assert.equal(noted(F1), "", "nothing to tell about a file that applied");

    const badRow = await row(BAD);
    assert.equal(badRow.execution, "box", "an invalid file does not hold the job");
    assert.equal(badRow.quiet_minutes, null);
    assert.ok(!(await promptOf(BAD)).includes("This repository's instructions"));
    assert.match(noted(BAD), /autonomy[\s\S]*without the file/, "but the issue is told");
    assert.match(noted(GONE), /asks for model claude-gone/, "and so is a model nobody reports");

    const downRow = await row(DOWN);
    assert.deepEqual([downRow.stage, downRow.t3_thread_id], ["queued", null], "a file that can't be read now holds the job for the next pass");
    assert.ok(events.slice(eventsBefore).some((e) => e.event === "override:waiting" && JSON.stringify(e.detail).includes("GitHub is down")), "and the log says why");

    // A launch that fails takes its quiet minutes off the job again.
    files[down] = files[full]!;
    failClone = true;
    await launchQueued();
    failClone = false;
    const released = await row(DOWN);
    assert.deepEqual([released.stage, released.t3_thread_id, released.quiet_minutes], ["queued", null, null]);
  } finally {
    failClone = false;
    Object.assign(overrideRuntime, realOverrides);
    Object.assign(sandboxRuntime, realSandbox);
    Object.assign(config.factory, { maxInFlight: realLimits.maxInFlight, repos: realLimits.repos });
    config.factory.box.maxParallel = realLimits.box;
  }

  // A box never hibernates, whatever its stage.
  const hibernated = await hibernateIdle();
  assert.ok(Array.isArray(hibernated) && !hibernated.some((r) => r.startsWith(`${key("HELD")}:`)), `hibernate leaves a box alone: ${JSON.stringify(hibernated)}`);
  assert.ok(!boxes.get(held.id)!.deleted);

  // A finished job gives its box back: delivered, deleted, recorded.
  const D = await existingBox(true);
  const dKey = await insert("D", { stage: "failed", t3_thread_id: D.ref, sandbox_id: D.ref, execution: "box" });
  const torn = await teardownFinished();
  assert.ok(Array.isArray(torn) && torn.includes(`${dKey}:torn down`), JSON.stringify(torn));
  assert.equal(D.box.deleted, true, "the box is deleted");
  assert.equal((await row(dKey)).sandbox_id, null);
  await retireSandbox(dKey, D.ref, null);

  // A stop ends the run itself; a box takes no message while it works.
  const E = await existingBox(true);
  const eKey = await insert("E", { stage: "failed", t3_thread_id: E.ref, sandbox_id: E.ref, execution: "box", stop_event_id: `stop:BX-${stamp}`, stage_summary: "stopped" });
  const eRow = await row(eKey);
  assert.deepEqual(await deliverStops(eRow.id), [eKey]);
  assert.ok(E.box.commands.some((c) => c.includes("kill -TERM 4242")), "the run is signalled");
  assert.equal((await row(eKey)).stop_sent_to, E.ref);

  // A box that is gone reads as a gone thread.
  const G = await existingBox(true);
  const gKey = await insert("G", { stage: "waiting", t3_thread_id: G.ref, sandbox_id: G.ref, execution: "box" });
  await fakeApi.delete(G.id);
  assert.equal(await threads.state(G.ref, hosts.forJob(await row(gKey))), "gone");

  // Recovery of a launch that died after recording its box: the run, if it started, is the thread.
  const stale = `pending:${Date.now() - 20 * 60_000}`;
  const R1 = await existingBox(true);
  const r1 = await insert("R1", { stage: "queued", t3_thread_id: stale, sandbox_id: R1.ref, execution: "box" });
  const R2 = await existingBox(false);
  const r2 = await insert("R2", { stage: "queued", t3_thread_id: stale, sandbox_id: R2.ref, execution: "box" });
  const recovered = await recoverPending(new Map());
  assert.equal(recovered.find((r) => r.key === r1)?.threadId, R1.ref, JSON.stringify(recovered));
  assert.equal((await row(r1)).t3_thread_id, R1.ref, "the started run is bound");
  assert.equal(recovered.find((r) => r.key === r2)?.threadId, null);
  assert.equal(R2.box.deleted, true, "a box whose run never started is deleted");
  assert.deepEqual([(await row(r2)).t3_thread_id, (await row(r2)).sandbox_id], [null, null]);

  // The reaper deletes what no job holds and is old enough, and nothing else.
  const stray = await existingBox(false, REAP_GRACE_MS + 60_000);
  const young = await existingBox(false, 60_000);
  const old = await existingBox(false, REAP_GRACE_MS + 60_000);
  await insert("OLD", { stage: "pr", t3_thread_id: old.ref, sandbox_id: old.ref, execution: "box" });
  await fakeApi.create({ labels: ["someone-else"] });
  const reaped = await reapBoxStrays();
  assert.ok(reaped.deleted.includes(stray.id) && stray.box.deleted, "an old box no job holds is deleted");
  assert.ok(!young.box.deleted && !old.box.deleted, "a young box and a held box stay");
  assert.ok(![...boxes.values()].some((x) => x.info.labels.includes("someone-else") && x.deleted), "a box that is not ours is never touched");

  console.log("box launch regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.delete(auditLog).where(like(auditLog.job_id, "linear:box-regress-%"));
  await db.delete(jobs).where(inArray(jobs.id, ids.map((id) => jobId("linear", id))));
  process.exit(process.exitCode ?? 0);
}
