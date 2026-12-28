import assert from "node:assert/strict";
import type { BoxApi, BoxInfo } from "../lib/box-api";
import type { ExecError } from "../lib/exec";
import type { JobHost } from "../lib/host";

// The Box backend's pieces, with no Box: a fake `fetch` for the REST client, a fake API for the host, and a fake host for setup and runs.

const { BOX_LABEL, BoxApiError, boxApi } = await import("../lib/box-api");
const { boxHost, commandScript, shellQuote } = await import("../lib/box-host");
const { interruptRun, parseResult, runScript, runStatus, startRun } = await import("../lib/box-agent");
const { BOX_BUNDLES, boxClaudeState, boxPaths, boxSettings, credentialHelper, ghWrapper, setupBox } = await import("../lib/box-setup");
const { reapBoxes, REAP_GRACE_MS, strayBoxes } = await import("../lib/box-reaper");
const { BOX_RUN_DIR, boxIdOf, boxRef, interruptJobRun, isBoxRef, jobRunStarted, readJobRun, sendToJobRun, startJobRun } = await import("../lib/box-job");
const { HostGoneError } = await import("../lib/host");

// --- the REST client
{
  const calls: { method: string; url: string; headers: Record<string, string>; body?: unknown }[] = [];
  const statuses = ["creating", "creating", "idle"];
  const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/v2/box") && init?.method === "POST") return answer(200, { id: "b1", status: statuses.shift(), labels: [BOX_LABEL], created_at: 1_700_000_000 });
    if (url.endsWith("/v2/box/b1") && (init?.method ?? "GET") === "GET") return answer(200, { id: "b1", status: statuses.shift() ?? "idle", labels: [BOX_LABEL], created_at: 1_700_000_000_000 });
    if (url.includes("/v2/box/b1/exec")) return answer(200, { output: "hi\n", error: "", exit_code: 3 });
    if (url.includes("/files/read?path=%2Fnope")) return answer(404, "no such file");
    if (url.includes("/files/read")) return answer(200, { content: "text" });
    if (url.includes("/v2/box?label=")) return answer(200, { boxes: null });
    if (init?.method === "DELETE") return answer(404, "gone");
    return answer(200, "");
  }) as typeof fetch;
  const api = boxApi({ apiKey: "k-secret", fetch: fake, pollMs: 1 });

  const box = await api.create({ labels: [BOX_LABEL], size: "medium", env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } });
  assert.equal(box.status, "idle", "create waits until the box leaves creating");
  assert.deepEqual(calls[0]!.body, { labels: [BOX_LABEL], runtime: "node", size: "medium", env_vars: { CLAUDE_CODE_OAUTH_TOKEN: "t" } });
  assert.equal(calls[0]!.headers["X-Box-Api-Key"], "k-secret", "the key goes in the header");
  assert.ok(!calls.some((c) => c.url.includes("k-secret")), "never in a URL");
  assert.equal(box.createdAtMs, 1_700_000_000_000, "seconds and milliseconds both read as milliseconds");

  assert.deepEqual(await api.exec("b1", ["sh", "-c", "x"]), { output: "hi\n", error: "", exitCode: 3 });
  assert.equal(await api.readFile("b1", "/nope"), null, "a missing file is null");
  assert.equal(await api.readFile("b1", "/yes"), "text");
  assert.deepEqual(await api.list(BOX_LABEL), [], "a list of null is empty");
  await api.delete("b1");

  const down = boxApi({ apiKey: "k", fetch: (async () => answer(500, "boom")) as typeof fetch });
  await assert.rejects(down.exec("b1", ["true"]), (error: unknown) => error instanceof BoxApiError && error.status === 500);
  const failing = boxApi({ apiKey: "k", fetch: (async (_: unknown, init?: RequestInit) => (init?.method === "POST" ? answer(200, { id: "b2", status: "error" }) : answer(200, {}))) as typeof fetch });
  await assert.rejects(failing.create({ labels: [] }), /failed to start/, "a box that errors while starting is not handed out");
  const stuck = boxApi({ apiKey: "k", createTimeoutMs: 5, pollMs: 1, fetch: (async () => answer(200, { id: "b3", status: "creating" })) as typeof fetch });
  await assert.rejects(stuck.create({ labels: [] }), /did not leave "creating"/);
}

// --- the host: a command is a shell script, a missing box is HostGoneError
{
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(commandScript("echo", ["a b", "$HOME"]), `'echo' 'a b' '$HOME' < /dev/null`, "arguments are quoted, so nothing expands");
  assert.equal(commandScript("cat", [], { cwd: "/w x", env: { A: "1 2" } }), `cd '/w x' && env A='1 2' 'cat' < /dev/null`);
  assert.match(commandScript("cat", [], { input: "secret text" }), /^printf %s '[A-Za-z0-9+/=]+' \| base64 -d \| 'cat'$/, "input travels base64");
  assert.ok(!commandScript("cat", [], { input: "secret text" }).includes("secret text"));
  assert.throws(() => commandScript("x", [], { env: { "A;rm": "1" } }), /not an environment variable name/);

  let gone = false;
  const execs: string[][] = [];
  const api: BoxApi = {
    create: async () => assert.fail("create"),
    get: async () => (gone ? null : { id: "b1", status: "idle", labels: [], createdAtMs: 0 }),
    list: async () => [],
    exec: async (_id, argv) => {
      execs.push(argv);
      if (gone) throw new BoxApiError("404", 404);
      if (argv[2]!.includes("'false'")) return { output: "", error: "bad", exitCode: 1 };
      if (argv[2]!.includes("'fail'")) return { output: "o", error: "e", exitCode: 7 };
      if (argv[2]!.includes("'slow'")) throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
      return { output: "ok", error: "", exitCode: 0 };
    },
    writeFile: async () => {
      if (gone) throw new BoxApiError("404", 404);
    },
    readFile: async () => null,
    delete: async () => {},
  };
  const host = boxHost("b1", api);
  assert.deepEqual(await host.run("echo", ["x"]), { stdout: "ok", stderr: "" });
  await assert.rejects(host.run("fail", []), (error: ExecError) => error.code === 7 && error.stdout === "o" && error.stderr === "e" && error.killed === false, "a failed command carries its code and output");
  await assert.rejects(host.run("slow", [], { timeoutMs: 5 }), (error: ExecError) => error.killed === true, "a deadline is killed: true");
  assert.equal(await host.exists("/x"), true);
  assert.equal(await host.exists("/x").then(() => host.run("false", [])).catch((e: ExecError) => e.code), 1);
  assert.equal(await host.readFile("/missing"), null, "a missing file in a live box is null");
  gone = true;
  await assert.rejects(host.run("echo", []), HostGoneError, "a deleted box is HostGoneError");
  await assert.rejects(host.writeFile("/a", "b"), HostGoneError);
  await assert.rejects(host.readFile("/a"), HostGoneError, "a null read in a box that is gone is not a missing file");
}

// --- a run: the script, how it is told apart from running, died and finished
{
  const spec = { dir: "/r/run 1", repo: "/w/repo", prompt: "do it", model: "claude-sonnet-5-5", maxUsd: 3, path: ["/home/u/.local/bin"] };
  const script = runScript(spec);
  assert.match(script, /^PATH='\/home\/u\/\.local\/bin':\$PATH; export PATH$/m);
  assert.match(script, /cd '\/w\/repo' \|\| /);
  assert.match(script, /claude -p --model claude-sonnet-5-5 --dangerously-skip-permissions --max-budget-usd 3 --output-format json "\$\(cat '\/r\/run 1\/prompt.txt'\)" > '\/r\/run 1\/out.json'/);
  assert.match(script, /echo \$\? > '\/r\/run 1\/exit'/, "the exit code is written last");
  assert.ok(!script.includes("do it"), "the prompt is a file, never part of the script");
  assert.match(runScript({ ...spec, resume: "0f3a9c1e-1111-4222-8333-444455556666" }), /--resume 0f3a9c1e-1111-4222-8333-444455556666/);
  assert.throws(() => runScript({ ...spec, model: "x; rm -rf /" }), /not a model name/);
  assert.throws(() => runScript({ ...spec, resume: "$(evil)" }), /not a session id/);
  assert.throws(() => runScript({ ...spec, maxUsd: -1 }), /maxUsd/);

  const resultJson = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s-1234567890", total_cost_usd: 0.18, num_turns: 13, duration_ms: 82000 });
  assert.deepEqual(parseResult(resultJson), { text: "done", sessionId: "s-1234567890", costUsd: 0.18, turns: 13, durationMs: 82000, isError: false, subtype: "success" });
  assert.equal(parseResult(`[{"type":"system"},${resultJson}]`)?.text, "done", "a list of events ends with the result");
  assert.equal(parseResult("not json"), null);
  assert.equal(parseResult(JSON.stringify({ type: "system" })), null);
  assert.equal(parseResult(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true }))?.isError, true);

  const files = new Map<string, string>();
  const ran: string[] = [];
  let alive = true;
  const host: JobHost = {
    t3: "t3",
    run: async (_c, args) => {
      ran.push(args[1]!);
      if (args[1]!.startsWith("kill -0")) {
        if (!alive) throw Object.assign(new Error("exit 1"), { code: 1 });
      }
      if (args[1]!.includes("& echo $!")) files.set("/r/run 1/pid", "4242\n");
      return { stdout: "", stderr: "" };
    },
    readFile: async (p) => files.get(p) ?? null,
    writeFile: async (p, t) => void files.set(p, t),
    exists: async (p) => files.has(p),
    list: async () => [],
    mtimeMs: async () => 0,
    remove: async () => {},
  };
  assert.deepEqual(await runStatus(host, spec.dir), { state: "none" }, "never started");
  await startRun(host, spec);
  assert.equal(files.get("/r/run 1/prompt.txt"), "do it");
  assert.equal(files.get("/r/run 1/run.sh"), script);
  assert.ok(ran.some((c) => c.startsWith("nohup sh '/r/run 1/run.sh'")), "started in the background");
  assert.deepEqual(await runStatus(host, spec.dir), { state: "running" });
  alive = false;
  assert.deepEqual(await runStatus(host, spec.dir), { state: "died", interrupted: false }, "gone without an exit code");
  await interruptRun(host, spec.dir);
  assert.ok(ran.some((c) => c.includes("kill -TERM 4242") && c.includes("pkill -TERM -P 4242")));
  files.set("/r/run 1/interrupted", "");
  assert.deepEqual(await runStatus(host, spec.dir), { state: "died", interrupted: true });
  files.set("/r/run 1/exit", "0\n");
  files.set("/r/run 1/out.json", resultJson);
  const finished = await runStatus(host, spec.dir);
  assert.equal(finished.state === "finished" && finished.result?.costUsd, 0.18, "finished wins over everything else");
}

// --- setup: the wiring a box needs, in order, and what never lands where
{
  const files = new Map<string, string>();
  const scripts: string[] = [];
  const host: JobHost = {
    t3: "t3",
    run: async (_c, args) => {
      scripts.push(args[1]!);
      return { stdout: args[1]!.includes("$HOME") ? "/home/boxuser" : args[1]!.includes("command -v gh") ? "/usr/local/bin/gh\n" : "", stderr: "" };
    },
    readFile: async (p) => files.get(p) ?? null,
    writeFile: async (p, t) => void files.set(p, t),
    exists: async (p) => files.has(p),
    list: async () => [],
    mtimeMs: async () => 0,
    remove: async () => {},
  };
  files.set("/home/boxuser/.claude/settings.json", JSON.stringify({ enabledPlugins: { "pstack@pstack-claude": true } }));
  const bundles = Object.fromEntries(BOX_BUNDLES.map((b) => [b, `// ${b}`])) as Record<(typeof BOX_BUNDLES)[number], string>;
  const p = await setupBox(host, {
    bundles,
    playbooks: { "factory.md": "playbook", "kinds/feature.md": "feature" },
    ingest: { ingestUrl: "https://ingest.example/x", secret: "ingest-secret" },
    githubToken: "github_pat_SECRET",
    repo: "owner/name",
    branch: "factory/ABC-1",
    pstack: { repo: "o/pstack", commit: "a".repeat(40), plugin: "pstack@pstack-claude" },
  });
  assert.deepEqual(p, boxPaths("/home/boxuser"));
  for (const bundle of BOX_BUNDLES) assert.equal(files.get(`${p.factoryRoot}/${bundle}`), `// ${bundle}`);
  assert.equal(files.get(`${p.playbooks}/kinds/feature.md`), "feature");
  assert.ok(files.has("/home/boxuser/.config/projecthub-factory/bin/report.ts") && files.has("/home/boxuser/.config/projecthub-factory/bin/factory-report.ts"), "the shims a repo's committed wiring runs");

  const settings = JSON.parse(files.get(p.userSettings)!);
  assert.deepEqual(settings.enabledPlugins, { "pstack@pstack-claude": true }, "what PStack's install wrote is kept");
  const hooks = Object.values(settings.hooks as Record<string, { hooks: { async?: boolean; command: string }[] }[]>).flat().flatMap((e) => e.hooks);
  assert.ok(hooks.length >= 5 && hooks.every((h) => h.command.includes(p.factoryRoot) && h.async !== true), "every hook is the factory's, and synchronous");
  const state = JSON.parse(files.get(p.userConfig)!);
  assert.equal(state.projects[p.repoDir].hasTrustDialogAccepted, true, "the checkout is trusted, or its MCP server is never started");
  assert.equal(state.hasCompletedOnboarding, true);
  assert.ok(state.mcpServers["factory-report"]);

  assert.equal(files.get(p.githubToken), "github_pat_SECRET");
  for (const [path, text] of files) if (path !== p.githubToken) assert.ok(!text.includes("github_pat_SECRET"), `the token is in the one file, not in ${path}`);
  assert.ok(scripts.every((s) => !s.includes("github_pat_SECRET")), "and in no command line");
  assert.match(files.get(`${p.bin}/gh`)!, /GH_TOKEN="\$\(cat '\/home\/boxuser\/\.config\/projecthub-factory\/github-token'\)" exec '\/usr\/local\/bin\/gh'/);
  assert.ok(scripts.some((s) => s.includes("chmod 600") && s.includes("credential.helper")));
  assert.match(files.get(`${p.repoDir}/.git/hooks/pre-push`)!, /secrets\.ts' --pre-push/);
  assert.ok(scripts.some((s) => s.includes("git clone -q https://github.com/owner/name") && s.includes("checkout -q -b 'factory/ABC-1'")));
  assert.ok(scripts.findIndex((s) => s.includes("claude plugin install")) < scripts.findIndex((s) => s.includes("git clone")), "PStack first: it edits the settings the factory then merges into");
  assert.equal(credentialHelper("/t"), `#!/bin/sh\ntest "$1" = get || exit 0\necho username=x-access-token\necho "password=$(cat '/t')"\n`);
  assert.equal(ghWrapper("/t", "/g"), `#!/bin/sh\nGH_TOKEN="$(cat '/t')" exec '/g' "$@"\n`);
  assert.deepEqual(boxSettings({}, "/f").hooks && Object.keys(boxSettings({}, "/f").hooks as object).sort(), ["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "SubagentStop"]);
  assert.deepEqual((boxClaudeState({ projects: { "/r": { allowedTools: ["x"] } } }, "/f", "/r").projects as Record<string, unknown>)["/r"], { allowedTools: ["x"], hasTrustDialogAccepted: true }, "an existing project entry keeps its own settings");

  const input = { bundles, playbooks: {}, ingest: { ingestUrl: "u", secret: "s" }, githubToken: "t", repo: "o/n", branch: "b", pstack: { repo: "o/p", commit: "a".repeat(40), plugin: "p@p" } };
  await assert.rejects(setupBox(host, { ...input, repo: "not a repo" }), /not an owner\/name repo/);
  await assert.rejects(setupBox(host, { ...input, branch: "x; rm" }), /not a branch name/);
  const noGh: JobHost = { ...host, run: async (_c, args) => (args[1]!.includes("command -v gh") ? Promise.reject(Object.assign(new Error("none"), { code: 1 })) : host.run(_c, args)) };
  await assert.rejects(setupBox(noGh, input), /box setup failed at GitHub access: the box has no gh/);

  scripts.length = 0;
  await setupBox(host, { ...input, base: "develop" });
  assert.ok(scripts.some((s) => s.includes("git clone -q --branch 'develop' https://github.com/o/n")), "the job's branch is cut from the repo's base branch");
  await assert.rejects(setupBox(host, { ...input, base: "x; rm" }), /not a branch name/);
  const elsewhere: JobHost = { ...host, run: async (_c, args) => (args[1]!.includes("$HOME") ? { stdout: "/root", stderr: "" } : host.run(_c, args)) };
  await assert.rejects(setupBox(elsewhere, input), /the box's home is \/root, not \/home\/boxuser/, "the run directory the runner reads later must be where setup left it");
}

// --- a job's thread in a box: the one background run
{
  assert.equal(boxRef("abc"), "box:abc");
  assert.equal(isBoxRef("box:abc"), true);
  assert.equal(isBoxRef("pending:1"), false, "a launch marker is not a box");
  assert.equal(isBoxRef(null), false);
  assert.equal(boxIdOf("box:abc"), "abc");

  const dir = BOX_RUN_DIR;
  const files = new Map<string, string>();
  const ran: string[] = [];
  let alive = true;
  let gone = false;
  const host: JobHost = {
    t3: "t3",
    run: async (_c, args) => {
      if (gone) throw new HostGoneError("gone");
      ran.push(args[1]!);
      if (args[1]!.startsWith("kill -0") && !alive) throw Object.assign(new Error("exit 1"), { code: 1 });
      if (args[1]!.includes("& echo $!")) files.set(`${dir}/pid`, "4242\n");
      if (args[1]!.startsWith("touch ") && args[1]!.includes("interrupted")) files.set(`${dir}/interrupted`, "");
      if (args[1]!.includes("rm -f")) for (const name of ["exit", "out.json", "interrupted"]) files.delete(`${dir}/${name}`);
      return { stdout: "", stderr: "" };
    },
    readFile: async (p) => (gone ? Promise.reject(new HostGoneError("gone")) : (files.get(p) ?? null)),
    writeFile: async (p, t) => void files.set(p, t),
    exists: async (p) => files.has(p),
    list: async () => [],
    mtimeMs: async () => 0,
    remove: async () => {},
  };

  assert.deepEqual(await readJobRun(host), { state: "stopped", status: "no run", lastMessage: null }, "bound but nothing ran: stopped, so the watchdog notices");
  assert.equal(await jobRunStarted(host), false);
  await startJobRun(host, "the launch message", { model: "claude-sonnet-5-5", maxUsd: 5 });
  assert.equal(await jobRunStarted(host), true);
  assert.deepEqual(await readJobRun(host), { state: "running", status: "running", lastMessage: null });
  assert.equal(files.get(`${dir}/prompt.txt`), "the launch message");
  assert.match(files.get(`${dir}/run.sh`)!, /--max-budget-usd 5/);
  assert.match(files.get(`${dir}/run.sh`)!, /cd '\/home\/boxuser\/work\/repo'/);
  assert.match(files.get(`${dir}/run.sh`)!, /PATH='\/home\/boxuser\/\.local\/bin':\$PATH/, "the factory's gh and factory-verify come first");
  await assert.rejects(sendToJobRun(host, "more"), /has not ended/, "a run in progress takes no message");

  const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "opened the PR", session_id: "0f3a9c1e-1111-4222-8333-444455556666", total_cost_usd: 0.2 });
  files.set(`${dir}/exit`, "0\n");
  files.set(`${dir}/out.json`, result);
  assert.deepEqual(await readJobRun(host), { state: "stopped", status: "success", lastMessage: "opened the PR" });
  await sendToJobRun(host, "merge main in");
  assert.equal(files.get(`${dir}/prompt.txt`), "merge main in");
  assert.match(files.get(`${dir}/run.sh`)!, /--resume 0f3a9c1e-1111-4222-8333-444455556666/);
  assert.match(files.get(`${dir}/run.sh`)!, /--model claude-sonnet-5-5 .*--max-budget-usd 5/, "a resumed run keeps how the first one started");
  assert.ok(!files.has(`${dir}/exit`), "a new run clears the old exit code");

  files.delete(`${dir}/pid`);
  files.set(`${dir}/pid`, "4242\n");
  alive = false;
  assert.deepEqual(await readJobRun(host), { state: "stopped", status: "died", lastMessage: null });
  await assert.rejects(sendToJobRun(host, "again"), /left no session/, "a run that died has nothing to continue");
  await interruptJobRun(host);
  assert.deepEqual(await readJobRun(host), { state: "stopped", status: "interrupted", lastMessage: null });

  gone = true;
  await assert.rejects(readJobRun(host), HostGoneError, "a box that is gone says so, and the thread reads as gone");
}

// --- the reaper
{
  const now = 10_000_000_000;
  const box = (id: string, over: Partial<BoxInfo> = {}): BoxInfo => ({ id, status: "idle", labels: [BOX_LABEL], createdAtMs: now - REAP_GRACE_MS - 1, ...over });
  const boxes = [box("held"), box("stray"), box("young", { createdAtMs: now - 60_000 }), box("foreign", { labels: ["someone-else"] }), box("unaged", { createdAtMs: null })];
  assert.deepEqual(strayBoxes(boxes, new Set(["held"]), now).map((b) => b.id), ["stray"], "ours, not held, old enough");
  const deleted: string[] = [];
  const api = { list: async () => boxes, delete: async (id: string) => (id === "stray2" ? Promise.reject(new Error("api down")) : void deleted.push(id)) } as unknown as BoxApi;
  const result = await reapBoxes({ ...api, list: async () => [...boxes, box("stray2")] } as BoxApi, new Set(["held"]), now);
  assert.deepEqual(result.deleted, ["stray"]);
  assert.deepEqual(result.failed, [{ id: "stray2", reason: "api down" }], "one failure does not stop the rest");
  assert.deepEqual(result.unaged, ["unaged"], "a box of unknown age is reported, never deleted");
}

console.log("box regressions passed");
