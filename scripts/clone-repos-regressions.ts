import "./test-guard";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// factory.cloneReposInto: the runner clones what the panel lets it work in and takes local jobs for
// it, with the hooks in the user's own Claude Code setup. GitHub is a folder of bare repos here, and
// Claude Code and T3 are fakes.

const { like } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { repoSettings } = await import("../db/schema");
const { factorySchema } = await import("../lib/config");
const { localHost } = await import("../lib/host");
const { slashed } = await import("../lib/platform");
const { withHooks, withMachineHooks } = await import("../lib/target-wiring");
const { addToConfig, claudeFiles, reportsHere, wireMachine } = await import("../lib/wire-machine");
const { cloneMissingRepos, cloneReposIdle, cloneRuntime, resetCloneRepos, RETRY_AFTER_MS } = await import("../runner/clone-repos");
const { config } = await import("../runner/config");
const { inventoryCollectors } = await import("../runner/heartbeat");

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "clone-repos-")));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "pipe", encoding: "utf8" }).trim();
// checkoutRepo reads the name from an origin that says github.com.
const bare = (repo: string) => join(dir, "github.com", `${repo}.git`);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

function publish(repo: string, branch: string) {
  const seed = mkdtempSync(join(dir, "seed-"));
  execFileSync("git", ["init", "-q", "-b", branch, seed]);
  git(seed, "commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(dirname(bare(repo)), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", seed, bare(repo)], { stdio: "pipe" });
}

try {
  // The setting: off by default, a full path or one under the home directory.
  assert.equal(factorySchema.parse({}).cloneReposInto, undefined);
  assert.ok(!factorySchema.parse({ cloneReposInto: "~/work" }).cloneReposInto!.startsWith("~"));
  assert.throws(() => factorySchema.parse({ cloneReposInto: "work" }), /must be a full path/);
  assert.deepEqual(factorySchema.parse({}).repoFolders, {});
  assert.throws(() => factorySchema.parse({ repoFolders: { "o/app": "work" } }), /must be a full path/);
  assert.throws(() => factorySchema.parse({ repoFolders: { app: "~/work" } }), /owner\/name/);

  // The user's Claude Code setup gains the hooks and the server, once, beside what is there.
  {
    const home = join(dir, "home");
    const files = claudeFiles({}, home);
    assert.deepEqual(claudeFiles({ CLAUDE_CONFIG_DIR: join(dir, "cc") }, home), { settings: join(dir, "cc", "settings.json"), state: join(dir, "cc", ".claude.json"), shim: files.shim });
    const calls: string[][] = [];
    const host = {
      ...localHost,
      run: async (command: string, args: string[]) => {
        assert.equal(command, "claude");
        calls.push(args);
        const state = existsSync(files.state) ? read(files.state) : {};
        const servers = { ...(state.mcpServers as Record<string, unknown>) };
        if (args[1] === "remove") delete servers["factory-report"];
        else servers["factory-report"] = JSON.parse(args.at(-1)!);
        writeFileSync(files.state, JSON.stringify({ ...state, mcpServers: servers }));
        return { stdout: "", stderr: "" };
      },
    };
    await assert.rejects(wireMachine(host, files), /install-runner/, "without the shims the hooks would run nothing");
    for (const path of [files.shim, files.settings]) mkdirSync(dirname(path), { recursive: true });
    writeFileSync(files.shim, "");
    const mine = { type: "command", command: "my-hook" };
    writeFileSync(files.settings, JSON.stringify({ model: "opus", permissions: { allow: ["Bash(ls)"], deny: ["Read(.env)"] }, hooks: { Stop: [{ hooks: [mine] }] } }));
    writeFileSync(files.state, JSON.stringify({ projects: { a: 1 }, mcpServers: { other: { command: "x" } } }));
    assert.deepEqual(await wireMachine(host, files), [files.settings, files.state]);
    const settings = read(files.settings) as { model: string; permissions: unknown; hooks: Record<string, { hooks: { command: string }[] }[]> };
    assert.equal(settings.model, "opus");
    assert.deepEqual(settings.permissions, { allow: ["Bash(ls)", "mcp__factory-report__report_stage"], deny: ["Read(.env)"] });
    assert.deepEqual(settings.hooks.Stop!.map((e) => e.hooks[0]!.command), ["my-hook", 'bun "$HOME/.config/projecthub-factory/bin/report.ts" --machine']);
    assert.ok(!("enabledMcpjsonServers" in settings), "no project's own server is approved by name");
    assert.deepEqual(Object.keys(read(files.state).mcpServers as object), ["other", "factory-report"]);
    assert.deepEqual(await wireMachine(host, files), [], "a second time changes nothing");
    assert.equal(calls.length, 1);
    writeFileSync(files.state, JSON.stringify({ mcpServers: { "factory-report": { command: "bun", args: ["/old/factory-report.ts"] } } }));
    await wireMachine(host, files);
    assert.deepEqual(calls.slice(1).map((c) => c[1]), ["remove", "add-json"], "an entry from elsewhere is replaced");
    writeFileSync(files.settings, "{ // mine");
    await assert.rejects(wireMachine(host, files));
    assert.equal(readFileSync(files.settings, "utf8"), "{ // mine", "a file it can't read is left as it is");
    assert.deepEqual(withHooks(withMachineHooks({})).hooks, withHooks({}).hooks, "one set of hooks replaces the other");
  }

  // Which repos: the enabled ones, each with its base branch.
  const stamp = Date.now();
  const row = (repo: string, more: Partial<typeof repoSettings.$inferInsert> = {}) => ({ repo, updated_at: new Date(), updated_by: "test", ...more });
  await db.insert(repoSettings).values([row(`clone-${stamp}/a`), row(`clone-${stamp}/b`, { base_branch: "develop" }), row(`clone-${stamp}/off`, { enabled: false })]);
  assert.deepEqual(
    (await cloneRuntime.repos()).filter((r) => r.repo.startsWith(`clone-${stamp}/`)).sort((a, b) => a.repo.localeCompare(b.repo)),
    [{ repo: `clone-${stamp}/a`, base: "main" }, { repo: `clone-${stamp}/b`, base: "develop" }],
  );
  await db.delete(repoSettings).where(like(repoSettings.repo, `clone-${stamp}/%`));

  const into = join(dir, "work");
  const configPath = join(dir, "config.json");
  const inventory = inventoryCollectors();
  let now = Date.parse("2026-12-25T10:00:00Z");
  let repos = [{ repo: "o/app", base: "develop" }];
  const checkouts: string[] = [];
  const logged: { event: string; detail: Record<string, unknown> }[] = [];
  const projects: string[] = [];
  const commands: string[] = [];
  let t3Up = false;
  let wires = 0;
  let wire = async (): Promise<string[]> => {
    throw new Error("no shims");
  };
  let folders: ReturnType<typeof cloneRuntime.folders> = { cloneReposInto: undefined, repoFolders: {} };
  Object.assign(cloneRuntime, {
    folders: () => folders,
    repos: async () => repos,
    checkouts: async () => checkouts,
    token: async () => "ghs_secret",
    url: (repo: string) => slashed(bare(repo)),
    wire: () => (wires++, wire()),
    now: () => now,
    log: (event: string, detail: Record<string, unknown>) => void logged.push({ event, detail }),
    addToConfig: (path: string) => addToConfig(path, configPath),
    host: {
      ...localHost,
      t3: "t3-fake",
      run: async (command: string, args: string[], options?: Parameters<typeof localHost.run>[2]) => {
        commands.push([command, ...args].join(" "));
        if (command !== "t3-fake") return localHost.run(command, args, options);
        if (!t3Up) throw new Error("T3 Code is not running.");
        if (args[0] === "thread" && !projects.includes(args[3]!)) throw new Error("no project");
        if (args[0] === "project") projects.push(args[2]!);
        return { stdout: "[]", stderr: "" };
      },
    },
  });
  let added = 0;
  const look = async () => {
    logged.length = 0;
    cloneMissingRepos(() => void added++);
    await cloneReposIdle();
    return logged.map((l) => l.event.replace("repo-clone:", ""));
  };
  const later = () => (now += RETRY_AFTER_MS + 1);
  writeFileSync(configPath, JSON.stringify({ secret: "s", factory: { maxInFlight: 2 } }));

  // Nothing happens without the setting, and no repo is taken on without the hooks.
  assert.deepEqual(await look(), []);
  assert.equal(wires, 0);
  folders = { cloneReposInto: into, repoFolders: {} };
  assert.deepEqual(await look(), ["error"]);
  assert.ok(!existsSync(into));

  // A clone with T3 down takes no local job yet; the failure is said once, and not retried every tick.
  wire = async () => ["settings.json"];
  publish("o/app", "develop");
  const app = join(into, "o", "app");
  assert.deepEqual(await look(), ["wired", "cloning", "failed"]);
  assert.deepEqual([read(configPath), config.factory.repos, added], [{ secret: "s", factory: { maxInFlight: 2 } }, [], 0]);
  commands.length = 0;
  assert.deepEqual(await look(), []);
  assert.equal(commands.length, 0);
  later();
  assert.deepEqual(await look(), []);

  // The next look finishes it: the running runner has the checkout, with no restart.
  t3Up = true;
  later();
  assert.deepEqual(await look(), ["added"]);
  assert.deepEqual([projects, config.factory.repos, added], [[app], [app], 1]);
  assert.deepEqual(read(configPath), { secret: "s", factory: { maxInFlight: 2, repos: [app] } }, "the file gains the checkout and no defaults");
  assert.deepEqual(await inventory.repos(), [{ path: app, origin: "o/app" }], "and the panel hears of it from the collectors made at startup");
  assert.equal(git(app, "status", "--porcelain"), "");
  assert.equal(git(bare("o/app"), "for-each-ref", "--format=%(refname)"), "refs/heads/develop", "nothing is pushed to the repository");
  assert.ok(!commands.some((c) => c.includes("ghs_secret")), "the token is never in an argument");
  assert.doesNotMatch(readFileSync(join(app, ".git", "config"), "utf8"), /ghs_secret|credential/);
  assert.equal(wires, 2, "the hooks are looked at once per process");
  checkouts.push("O/App");
  later();
  commands.length = 0;
  assert.deepEqual(await look(), []);
  assert.equal(commands.length, 0, "a repo with a checkout is left alone");

  // Whose sessions the machine's hooks report: the checkouts' and their worktrees', unless the repo commits hooks.
  assert.equal(reportsHere({ mainRoot: slashed(app), toplevel: join(dir, "a-worktree") }, [app]), true);
  assert.equal(reportsHere({ mainRoot: join(into, "o") }, [app]), false);
  assert.equal(reportsHere({}, [app]), false);
  mkdirSync(join(dir, "wired", ".claude"), { recursive: true });
  writeFileSync(join(dir, "wired", ".claude", "settings.json"), JSON.stringify(withHooks({})));
  assert.equal(reportsHere({ mainRoot: app, toplevel: join(dir, "wired") }, [app]), false);

  // One repo failing holds back no other.
  resetCloneRepos();
  publish("o/good", "main");
  publish("o/nobase", "master");
  publish("o/taken", "main");
  execFileSync("git", ["clone", "-q", slashed(bare("o/nobase")), join(into, "o", "taken")], { stdio: "pipe" });
  // What a clone cut short leaves behind.
  mkdirSync(join(into, "o", ".cloning-good"), { recursive: true });
  writeFileSync(join(into, "o", ".cloning-good", "half"), "");
  repos = ["o/missing", "o/nobase", "o/taken", "../x", "o/good"].map((repo) => ({ repo, base: "main" }));
  await look();
  const outcome = (repo: string) => logged.filter((l) => l.detail.repo === repo).at(-1)!;
  assert.equal(outcome("o/missing").event, "repo-clone:failed");
  assert.ok(!existsSync(join(into, "o", "missing")), "a failed clone leaves no checkout");
  assert.match(String(outcome("o/nobase").detail.error), /has no branch main; set its Base branch/);
  assert.match(String(outcome("o/taken").detail.error), /is a clone of o\/nobase, not o\/taken/, "what is at the path is not touched");
  assert.equal(outcome("../x"), undefined, "a name that would climb out of the folder is never used");
  assert.ok(!existsSync(join(dir, "x")));
  assert.equal(outcome("o/good").event, "repo-clone:added");
  assert.ok(!existsSync(join(into, "o", "good", "half")));

  // A folder named for one repo: a clone that is there is used as it is, and any other place gets a new one.
  resetCloneRepos();
  for (const repo of ["o/mine", "o/fresh", "o/empty", "o/other", "o/files", "o/tree"]) publish(repo, "main");
  const at = (name: string) => join(dir, "elsewhere", name);
  mkdirSync(at("empty"), { recursive: true });
  execFileSync("git", ["clone", "-q", slashed(bare("o/mine")), at("my-copy")], { stdio: "pipe" });
  writeFileSync(join(at("my-copy"), "draft.txt"), "unsaved work");
  git(at("my-copy"), "checkout", "-q", "-b", "my-branch");
  mkdirSync(at("files"));
  writeFileSync(join(at("files"), "keep.txt"), "keep");
  git(at("my-copy"), "worktree", "add", "-q", "-b", "side", at("tree"));
  const names = { "O/Mine": at("my-copy"), "o/fresh": at("deep/fresh"), "o/empty": at("empty"), "o/files": at("files"), "o/tree": at("tree"), "o/typo": at("typo") };
  folders = { cloneReposInto: undefined, repoFolders: names };
  repos = ["o/mine", "o/fresh", "o/empty", "o/other", "o/files", "o/tree"].map((repo) => ({ repo, base: "main" }));
  await look();
  assert.deepEqual(outcome("o/mine"), { event: "repo-clone:added", detail: { repo: "o/mine", path: at("my-copy") } });
  assert.ok(!logged.some((l) => l.event === "repo-clone:cloning" && l.detail.repo === "o/mine"));
  assert.deepEqual([readFileSync(join(at("my-copy"), "draft.txt"), "utf8"), git(at("my-copy"), "branch", "--show-current")], ["unsaved work", "my-branch"]);
  assert.equal(outcome("o/fresh").detail.path, at("deep/fresh"));
  assert.equal(outcome("o/empty").detail.path, at("empty"));
  assert.equal(outcome("o/other"), undefined, "without cloneReposInto only the named ones are taken on");
  assert.match(String(outcome("o/files").detail.error), /is not empty and is not a clone of o\/files/);
  assert.equal(readFileSync(join(at("files"), "keep.txt"), "utf8"), "keep");
  assert.match(String(outcome("o/tree").detail.error), /is a worktree/);
  assert.match(String(outcome("o/typo").detail.error), /the panel has no enabled repository by that name/);
  // Another folder is tried at once, and a named one wins over cloneReposInto.
  checkouts.push("o/mine", "o/fresh", "o/empty");
  folders = { cloneReposInto: into, repoFolders: { ...names, "o/files": at("files-2") } };
  await look();
  assert.equal(outcome("o/files").detail.path, at("files-2"));
  assert.equal(outcome("o/other").detail.path, join(into, "o", "other"));

  // One pass at a time.
  resetCloneRepos();
  let reads = 0;
  cloneRuntime.repos = async () => (reads++, []);
  cloneMissingRepos();
  cloneMissingRepos();
  await cloneReposIdle();
  assert.equal(reads, 1);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log("clone-repos regressions passed");
process.exit(0);
