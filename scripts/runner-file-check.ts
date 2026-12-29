import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { assetName } from "../cli/assets";
import { isWindows, runnerLogPath, slashed } from "../lib/platform";
import { connectCode, hashOf } from "../lib/machine-key";
import type { MachineRequest } from "../lib/machine-requests";
import { decode, encode } from "../lib/runner-api/codec";
import { plistPath, TASK, unitPath } from "../lib/runner-service";
import { setupPs1, setupSh } from "../lib/setup-script";

// Sets a machine up from factory-runner alone, as someone without this repository or Bun does: with
// the one command of the panel's Add machine page, and step by step: connect, add a repository, take
// a job from the panel and start its thread, update to another release. The panel, the releases, T3,
// Claude Code and the GitHub CLI are stand-ins, so nothing is installed or signed in to; the program,
// the shells, git and the operating system are real.
//   bun scripts/runner-file-check.ts <folder with the program scripts/build-runner.ts made> [--service]
// Everything happens in a temporary home. --service installs the real background service instead, in
// the real home, so it runs only on a CI machine that is thrown away.

const SERVICE = process.argv.includes("--service");
if (SERVICE && process.env.GITHUB_ACTIONS !== "true") throw new Error("--service replaces this machine's runner, so it runs on GitHub Actions only");
const given = process.argv[2];
if (!given || given.startsWith("--")) throw new Error("usage: bun scripts/runner-file-check.ts <folder with the program> [--service]");

/** A service that restarts after a failed start gets a second try within this. On GitHub's Windows machines each PowerShell the installer starts can take half a minute. */
const STEP_MS = !SERVICE ? 30_000 : isWindows ? 240_000 : 90_000;
const root = join(import.meta.dirname, "..");
const asset = assetName();
const built = join(resolve(given), asset);
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "runner-file-")));
const home = SERVICE ? homedir() : join(dir, "home");
const tools = join(dir, "tools");
const downloads = join(dir, "downloads");
const releases = join(dir, "releases");
for (const path of [home, tools, downloads, releases]) mkdirSync(path, { recursive: true });
const exe = isWindows ? ".exe" : "";
const bun = (...args: string[]) => execFileSync(process.execPath, args, { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
const say = (step: string) => console.log(`ok ${step}`);

// The one installed first is an older release than the one under test, which the update brings.
const OLD = "0".repeat(40);
bun("scripts/build-runner.ts", "--out", downloads, "--version", "older", "--commit", OLD);
const download = join(downloads, asset);
copyFileSync(built, join(releases, asset));
const [, version, commit] = /^factory-runner (\S+) \((\w+)\)$/.exec(execFileSync(built, ["version"], { cwd: dir, encoding: "utf8" }).trim())!;
assert.notEqual(commit, OLD);
bun("scripts/release-manifest.ts", releases, version!, commit!);

const fake = join(tools, `claude${exe}`);
bun("build", "scripts/fixtures/runner-file/fake-cli.ts", "--compile", "--outfile", fake);
for (const name of ["t3", "gh"]) copyFileSync(fake, join(tools, `${name}${exe}`));
const calls = () =>
  existsSync(join(tools, "calls.jsonl"))
    ? readFileSync(join(tools, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { name: string; args: string[]; input?: string })
    : [];
const launcher = join(home, ".t3", "bin", isWindows ? "t3.cmd" : "t3");
mkdirSync(dirname(launcher), { recursive: true });
if (isWindows) writeFileSync(launcher, `@echo off\r\n"${join(tools, "t3.exe")}" "${join(tools, "t3.js")}" %*\r\n`);
else copyFileSync(join(tools, "t3"), launcher);
if (!isWindows) {
  chmodSync(launcher, 0o755);
  rmSync(launcher);
  writeFileSync(launcher, `#!/bin/sh\nexec "${join(tools, "t3")}" "$@"\n`, { mode: 0o755 });
}

// checkoutRepo takes the name from an origin that says github.com.
const REPO = "smoke/app";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const origin = join(dir, "github.com", `${REPO}.git`);
const checkout = join(dir, "app");
mkdirSync(origin, { recursive: true });
git(origin, "init", "-q", "--bare", "-b", "main");
git(dir, "init", "-q", "-b", "main", checkout);
git(checkout, "commit", "-q", "--allow-empty", "-m", "init");
git(checkout, "remote", "add", "origin", slashed(origin));
git(checkout, "push", "-q", "origin", "main");

const KEY = `pfm_${"k".repeat(43)}`;
const now = new Date();
const task = { externalId: "t1", key: "TASK-1", title: "Say hello", url: "https://panel.invalid/tasks/TASK-1", description: "Say hello.", writeback: { kind: "board", taskId: "t1" }, sourceState: { announced: true, overrides: { harness: [], runsOn: [], repository: [] } } };
const job = {
  id: "board:t1", source: "board", external_id: "t1", key: task.key, title: task.title, url: task.url, description: task.description, repo: REPO,
  writeback: task.writeback, source_state: task.sourceState, stage: "queued", delivered_reply_ids: [], attempt: 1, budget_usd: 5, claimed_at: now, updated_at: now,
};
const seen = { uninstall: false, ops: [] as { name: string; input: unknown }[], claimed: false, thread: undefined as string | undefined, commit: undefined as string | undefined, events: [] as { kind: string }[] };
const answers: Record<string, (input: never) => unknown> = {
  "machine.hello": () => ({ machine: "m", ingestUrl: `${base}/ingest` }),
  "machine.inventory": ({ inventory }: { inventory: { runnerSha: string } }) => ((seen.commit = inventory.runnerSha), true),
  "machine.heartbeat": () => ({ uninstall: seen.uninstall }),
  "machine.uninstalled": () => undefined,
  "machine.maxJobs": () => null,
  "live.queries": () => null,
  "settings.read": () => ({ provider: "claudeAgent", model: "claude-opus-5", execution: "local" }),
  "settings.notifications": () => null,
  "board.ready": () => (seen.claimed ? [] : [task]),
  "jobs.claim": ({ ready }: { ready: { draft: { key: string } }[] }) => ((seen.claimed = true), { claimed: ready.map((r) => r.draft.key), inFlight: 0 }),
  "jobs.inFlight": () => 0,
  "jobs.toLaunch": () => (seen.claimed && !seen.thread ? [job] : []),
  "jobs.claimLaunch": () => true,
  "jobs.patch": ({ set }: { set: { t3_thread_id?: string } }) => ((seen.thread ??= set.t3_thread_id), { id: job.id }),
};
const letIn = new Set([KEY]);
let asking: MachineRequest | undefined;
let looks = 0;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const url = req.url!;
    if (url.startsWith("/releases/")) {
      const path = join(releases, url.slice("/releases/".length));
      return existsSync(path) ? res.end(readFileSync(path)) : res.writeHead(404).end();
    }
    if (url === "/ingest") {
      seen.events.push(...[(JSON.parse(body) as { events?: { kind: string }[] }).events ?? (JSON.parse(body) as { kind: string }[])].flat());
      return res.end("{}");
    }
    const script = { "/setup.sh": setupSh, "/setup.ps1": setupPs1 }[url];
    if (script) return res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end(script({ panel: base, downloads: `${base}/releases` }));
    const name = url.replace("/api/runner/", "");
    if (name === "connect") {
      asking = JSON.parse(body) as MachineRequest;
      return res.end(JSON.stringify({ code: connectCode(asking.key_hash) }));
    }
    const sent = (req.headers.authorization ?? "").replace("Bearer ", "");
    // Whoever has the page open lets the machine in at its second look.
    if (asking && hashOf(sent) === asking.key_hash && ++looks > 1) letIn.add(sent);
    if (!letIn.has(sent)) return res.writeHead(401).end(encode({ error: "not this machine's key" }));
    const input = body ? decode(body) : null;
    seen.ops.push({ name, input });
    res.end(encode(answers[name] ? answers[name](input as never) : []));
  });
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// A PATH without Bun, and nothing of the environment this check runs in that names the repository.
const which = (name: string) => execFileSync(isWindows ? "where.exe" : "which", [name], { encoding: "utf8" }).split(/\r?\n/)[0]!.trim();
const system = isWindows ? [join(process.env.SystemRoot!, "System32"), join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0")] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(systemroot|systemdrive|windir|comspec|pathext|temp|tmp|tmpdir|lang|user|username|userdomain|logname|xdg_runtime_dir|dbus_session_bus_address)$/i.test(name)));
const local = isWindows && SERVICE ? process.env.LOCALAPPDATA! : join(home, "AppData", "Local");
const env: NodeJS.ProcessEnv = {
  ...kept,
  NODE_ENV: "production",
  PATH: [tools, dirname(which("git")), ...system].join(delimiter),
  HOME: home,
  USERPROFILE: home,
  APPDATA: isWindows && SERVICE ? process.env.APPDATA : join(home, "AppData", "Roaming"),
  LOCALAPPDATA: local,
  FACTORY_RELEASES_URL: `${base}/releases`,
};

function run(program: string, args: string[], { input = "", cwd = dir, extra = {} }: { input?: string; cwd?: string; extra?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; out: string }>((done, failed) => {
    const child = spawn(program, args, { cwd, env: { ...env, ...extra }, windowsHide: true });
    const timer = setTimeout(() => child.kill(), STEP_MS);
    child.on("error", (error) => (clearTimeout(timer), failed(error)));
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data: Buffer) => void (out += data.toString()));
    child.on("close", (code) => (clearTimeout(timer), done({ code, out })));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
async function succeeds(program: string, args: string[], options?: Parameters<typeof run>[2]) {
  const { code, out } = await run(program, args, options);
  assert.equal(code, 0, `factory-runner ${args.join(" ")}\n${out}`);
  return out;
}
let once = "";
const log = () => (SERVICE ? (existsSync(runnerLogPath()) ? readFileSync(runnerLogPath(), "utf8") : "no log") : once).slice(-6000);
async function until(what: string, done: () => boolean, ms = STEP_MS) {
  for (const end = Date.now() + ms; !done(); await new Promise((next) => setTimeout(next, 500))) {
    assert.ok(Date.now() < end, `${what} did not happen in time\nasked: ${[...new Set(seen.ops.map((o) => o.name))].join(", ")}\n${log()}`);
  }
}

/** The Add machine page's command, on a machine of its own that has only T3's command line installer's `t3`. */
async function oneCommand() {
  const fresh = join(dir, "fresh");
  const t3 = join(fresh, ".local", "bin", isWindows ? "t3.cmd" : "t3");
  mkdirSync(dirname(t3), { recursive: true });
  writeFileSync(t3, isWindows ? `@echo off\r\n"${join(tools, "t3.exe")}" %*` : `#!/bin/sh\nexec '${join(tools, "t3")}' "$@"\n`, { mode: 0o755 });
  const extra = { HOME: fresh, USERPROFILE: fresh, APPDATA: join(fresh, "AppData", "Roaming"), LOCALAPPDATA: join(fresh, "AppData", "Local"), CHECK_PID: String(process.pid) };
  const flags = ["--yes", "--no-browser", "--no-start"];
  const paste = () =>
    isWindows
      ? run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `& ([scriptblock]::Create((irm ${base}/setup.ps1))) ${flags.join(" ")}`], { extra })
      : run("/bin/sh", ["-c", `sh -c "$(curl -fsSL ${base}/setup.sh)" sh ${flags.join(" ")}`], { extra });
  const settings = join(fresh, ".config", "projecthub-factory");
  const itsProgram = join(settings, "bin", `factory-runner${exe}`);

  writeFileSync(join(releases, asset), "tampered");
  assert.match((await paste()).out, /not what the release lists/);
  assert.ok(!existsSync(itsProgram), "a damaged download is not run");
  copyFileSync(built, join(releases, asset));

  const { out } = await paste();
  assert.match(out, /\nDone\. /, out);
  assert.ok(out.includes(`${base}/machines?connect=${connectCode(asking!.key_hash)}`), out);
  const saved = () => JSON.parse(readFileSync(join(settings, "config.json"), "utf8")) as { machineKey: string; panelUrl: string; factory: { cloneReposInto: string } };
  assert.equal(hashOf(saved().machineKey), asking!.key_hash, "it keeps the key whose hash it sent");
  assert.ok(!out.includes(saved().machineKey) && !JSON.stringify(asking).includes("pfm_"), "and neither shows nor sends the key");
  assert.deepEqual([saved().panelUrl, saved().factory.cloneReposInto], [base, "~/factory-repos"]);
  const did = calls().map((c) => [c.name, ...c.args].join(" "));
  for (const wanted of ["t3 service install", "claude plugin install pstack@pstack-claude"]) assert.ok(did.includes(wanted), did.join("\n"));
  assert.ok(!/install these|Missing/.test(out) && !did.some((call) => /login/.test(call)), out);
  assert.match(readFileSync(join(fresh, ".gitconfig"), "utf8"), /7\+smoke@users\.noreply\.github\.com/);

  const first = saved().machineKey;
  const again = (await paste()).out;
  assert.match(again, /is the latest release[^]*\nDone\. /, again);
  assert.equal(saved().machineKey, first, "run again, it keeps what is there");
  say("one command sets a fresh machine up, and run again changes nothing");
}

const config = join(home, ".config", "projecthub-factory");
const program = join(config, "bin", `factory-runner${exe}`);
try {
  await oneCommand();

  assert.ok(!existsSync(program), "the machine starts without a runner");
  if (!isWindows) chmodSync(download, 0o755);
  assert.equal((await run(download, ["nonsense"])).code, 2);
  assert.ok(!existsSync(program), "a mistyped command installs nothing");
  await assert.rejects(run("bun", ["--version"]), { code: "ENOENT" }, "Bun is not on this PATH");

  const connected = await succeeds(download, ["connect", "--panel", base], { input: `${KEY}\n` });
  assert.ok(/machine ID \S+/.test(connected) && !connected.includes(KEY));
  const saved = () => JSON.parse(readFileSync(join(config, "config.json"), "utf8")) as { machineKey: string; panelUrl: string; factory?: { repos: string[] } };
  assert.deepEqual([saved().machineKey, saved().panelUrl], [KEY, base]);
  assert.ok(existsSync(program) && existsSync(join(config, "app", "playbooks", "kinds", "feature.md")), "the download put itself and its files in place");
  say("connect, from a download in another folder");

  await succeeds(program, ["add-repo", checkout]);
  assert.deepEqual(saved().factory?.repos, [checkout]);
  const hooks = JSON.stringify(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")));
  assert.ok(hooks.includes(`${slashed(program)}\\" report --machine`) && !hooks.includes("bun "), hooks);
  const added = calls().find((c) => c.name === "claude" && c.args[1] === "add-json");
  assert.deepEqual((JSON.parse(added!.args.at(-1)!) as { command: string; args: string[] }).args, ["mcp"]);
  say("add-repo, with hooks that need no Bun");

  const dry = await succeeds(program, ["install", "--dry-run"]);
  assert.ok(dry.includes(isWindows ? JSON.stringify(program).slice(1, -1) : program) && !dry.includes(root) && !dry.includes("bun"), dry);
  say("install --dry-run names only the program");

  // The key it has no longer opens the panel, so setup connects it anew, and then has a runner to
  // start that was never installed, as on every new machine.
  if (SERVICE) {
    letIn.delete(KEY);
    console.log(await succeeds(program, ["setup", "--yes", "--no-browser"]));
    assert.equal(hashOf(saved().machineKey), asking!.key_hash);
  }
  else once = await succeeds(program, ["run", "--once"]);
  await until("the job's thread", () => seen.thread !== undefined);
  const started = calls().find((c) => c.name === "t3" && c.args[1] === "start")!;
  assert.ok(started.args.includes("factory/TASK-1") && started.input!.includes("Say hello."), JSON.stringify(started));
  const playbook = /The factory playbook is (\S.*?factory\.md)\./.exec(started.input!)![1]!;
  assert.ok(existsSync(playbook) && playbook.startsWith(slashed(config)), playbook);
  assert.equal(seen.thread, "thread-1");
  await until("an inventory", () => seen.commit === OLD);
  say(`${SERVICE ? "the installed service" : "the runner"} took a job and started its thread`);

  const hook = { hook_event_name: "SessionStart", session_id: "s1", cwd: checkout, source: "startup" };
  await succeeds(program, ["report", "--machine"], { input: JSON.stringify(hook), cwd: checkout });
  assert.ok(seen.events.some((e) => e.kind === "session_start"), "the hook reports a session");
  const rpc = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "report_stage", arguments: { stage: "verifying", summary: "Checking." } } },
  ];
  const told = await run(program, ["mcp"], { input: rpc.map((m) => `${JSON.stringify(m)}\n`).join(""), cwd: checkout, extra: { FACTORY_REPORTER: "hook" } });
  assert.ok(told.out.includes("Recorded stage verifying") && told.out.includes(`factory-runner${exe} verify`), told.out);
  assert.match(await succeeds(program, ["-e", "console.log(6 * 7)"], { extra: { BUN_BE_BUN: "1" } }), /^42/, "the calls to T3's MCP endpoint run in the program itself");
  say("the hook and the MCP server answer from the program");

  // The commands that need more than this check has still start, and say what is missing.
  for (const [command, missing] of [["verify", /not inside a git repository/], ["repo-secret", /Usage: .*factory-runner/], ["sandbox-image", /modal/i]] as const) {
    const { code, out } = await run(program, [command]);
    assert.ok(code !== 0 && missing.test(out), `${command}: ${code}\n${out}`);
  }
  say("verify, repo-secret and sandbox-image start");

  writeFileSync(join(releases, asset), "tampered");
  const refused = await run(program, ["update"]);
  assert.ok(refused.code === 1 && /nothing was changed/.test(refused.out), refused.out);
  assert.match(await succeeds(program, ["version"]), /older/);
  copyFileSync(built, join(releases, asset));
  const updated = await succeeds(program, SERVICE ? ["update"] : ["update", "--no-restart"]);
  assert.ok((await succeeds(program, ["version"])).includes(commit!), updated);
  if (!SERVICE) once = await succeeds(program, ["run", "--once"]);
  await until("a report from the new release", () => seen.commit === commit);
  assert.match(await succeeds(program, ["update"]), /is the latest release/);
  say("update, which refuses a damaged download");

  if (SERVICE) {
    /** Longer than a service waits before it starts a runner that ended again. */
    const stopped = async () => {
      await new Promise((next) => setTimeout(next, 3_000));
      const asked = seen.ops.length;
      await new Promise((next) => setTimeout(next, 15_000));
      assert.equal(seen.ops.length, asked, `the runner has stopped\n${log()}`);
    };
    const registered = () =>
      isWindows
        ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `@(Get-ScheduledTask | Where-Object TaskName -eq '${TASK}').Count`], { encoding: "utf8" }).trim() !== "0"
        : existsSync(process.platform === "linux" ? unitPath() : plistPath());
    assert.ok(registered());
    seen.uninstall = true;
    // The runner asks at its next heartbeat, every 90 seconds.
    await until("the goodbye of a runner the panel uninstalls", () => seen.ops.some((o) => o.name === "machine.uninstalled"), 240_000);
    seen.uninstall = false;
    // It ends what it is doing first; the supervisor on Windows gives it 20 seconds.
    await new Promise((next) => setTimeout(next, 25_000));
    await stopped();
    assert.ok(!registered(), "nothing is left to start it at the next sign-in");
    say("uninstall from the panel");

    const before = seen.ops.length;
    await succeeds(program, ["install"]);
    await until("a report after it is installed again", () => seen.ops.length > before);
    await succeeds(program, ["uninstall"]);
    await stopped();
    say("install again and uninstall");
  }
  console.log(`${asset} sets a machine up on its own`);
} finally {
  server.close();
  server.closeAllConnections();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    console.log(`left ${dir} behind: ${error instanceof Error ? error.message : String(error)}`);
  }
}
process.exit(0);
