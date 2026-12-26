import "./test-guard";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pullsClient } from "../lib/github/pulls";
import { localHost } from "../lib/host";
import { checkPushes, installPushCheck, localScanner } from "../lib/push-check";
import { addedInLog, addedInPatch, findSecrets, isEnvFile, wholeFile, type KnownSecret } from "../lib/secret-scan";
import { serve } from "./serve";

// This file is scanned like any other when a job pushes it, so every token in it is put together here.
const MIXED = "Zq8Lw3Rt6Yp1Vn5Kc9Hd2Mj7Xb4Fs0Ga";
const letters = (n: number) => (MIXED + MIXED + MIXED).slice(0, n);
const GITHUB = `ghp_${letters(36)}`;
const hex = (n: number) => "9f3c1e7ab2d4586019cd7e3fb8a24d6105".repeat(4).slice(0, n);
const url = (scheme: string, password: string, host: string) => `${scheme}://app:${password}@${host}/main`;

const kinds = (text: string, known: KnownSecret[] = []) => findSecrets([{ path: "a.ts", lines: [{ line: 1, text }] }], known).map((f) => f.kind);

// --- shapes
for (const [token, kind] of [
  [GITHUB, "a GitHub token"],
  [`github_pat_${letters(60)}`, "a GitHub token"],
  [`sk-ant-api03-${letters(40)}`, "an Anthropic key"],
  [`sk-proj-${letters(40)}`, "an OpenAI key"],
  [`sk-${letters(48)}`, "an OpenAI key"],
  [`xoxb-7206153498-${letters(24)}`, "a Slack token"],
  [`https://hooks.slack.com/services/T0AB/B0CD/${letters(24)}`, "a Slack webhook URL"],
  [`AKIA${"Q7ZL3WRT6YPVN5KC"}`, "an AWS access key"],
  [`AIza${letters(35)}`, "a Google API key"],
  [`sk_live_${letters(24)}`, "a live Stripe key"],
  [`npm_${letters(36)}`, "an npm token"],
  [`as-${letters(22)}`, "a Modal token secret"],
  [`pfm_${letters(43)}`, "a factory machine key"],
  [`pfr_${hex(64)}`, "a factory machine key"],
  [url("postgresql", letters(16), "ep-cool-1.eu.neon.tech"), "a database password"],
] as const) {
  assert.deepEqual(kinds(`const x = "${token}";`), [kind], kind);
  assert.deepEqual(kinds(`X=${token}`), [kind], `${kind} in a settings file`);
}
const header = (label: string) => `-----${"BEGIN"} ${label}-----`;
assert.deepEqual(kinds(header("RSA PRIVATE KEY")), ["a private key"]);
assert.deepEqual(kinds(`key: "${header("PRIVATE KEY")}\\nMIIE"`), ["a private key"], "on one line with escaped newlines");

// --- what must not stop a merge
for (const [text, why] of [
  [`"zod": ["zod@4.1.0", "", {}, "sha512-${letters(80)}=="],`, "a lockfile's integrity hash"],
  [`uses: actions/checkout@${hex(40)}`, "a commit id"],
  ["const className = 'task-list-item-with-a-very-long-name-that-goes-on-and-on-and-on';", "a long class name"],
  [`ghp_${"a".repeat(36)}`, "a repeated letter"],
  [`AKIA${"IOSFODNN7EXAMPLE"}`, "the example key in AWS's docs"],
  [url("postgres", "password", "localhost:5432"), "a local database"],
  [url("postgres", letters(16), "db:5432"), "a container's database"],
  [url("postgres", "password", "db.acme.io"), "a placeholder password"],
  [url("postgres", "p", "db.acme.io"), "a password of one letter"],
  ["xoxb-regression-token-from-a-test", "a made-up Slack token"],
  [url("postgres", "${DB_PASSWORD}", "db.acme.io"), "a variable"],
  [`if (text.includes("${header("PRIVATE KEY")}")) return;`, "code that looks for a key"],
  ["SHAPE = /ghp_[A-Za-z0-9]{36}/", "a pattern"],
] as const) assert.deepEqual(kinds(text), [], why);
const lockfile = join(import.meta.dirname, "../bun.lock");
assert.deepEqual(findSecrets([wholeFile("bun.lock", readFileSync(lockfile, "utf8"))]), [], "this repository's own lockfile");

// --- known values
const known = (value: string): KnownSecret[] => [{ name: "SHOP_KEY", value }];
assert.deepEqual(kinds("key = 'correct-horse-9'", known("correct-horse-9")), ["the value of SHOP_KEY"], "a value of no known shape");
assert.deepEqual(kinds("key = 'AcmeExample-0123456789'", known("AcmeExample-0123456789")), ["the value of SHOP_KEY"], "a value in use counts even when it looks made up");
for (const [value, why] of [["short", "a short one"], ["production", "a word"], ["https://api.acme.io/v1", "an address"], ["db.acme.io:5432", "a host"], ["eu-central-1", "a region"], ["your-key-here", "a placeholder"], [url("postgres", "s3cretpw", "localhost:5432"), "a local database"]] as const) {
  assert.deepEqual(kinds(`x = "${value}"`, known(value)), [], `${why} is no secret`);
}
const pem = [header("PRIVATE KEY"), letters(64), letters(64).toLowerCase(), "-----END PRIVATE KEY-----"].join("\n");
assert.deepEqual(kinds(letters(64), known(pem)), ["the value of SHOP_KEY"], "one line of a longer value");

// --- files and diffs
assert.deepEqual([".env", "apps/web/.env.local", ".env.production", ".ENV"].map(isEnvFile), [true, true, true, true]);
assert.deepEqual([".env.example", "a/.env.sample", ".env.test", "env.ts", "src/.environment"].map(isEnvFile), [false, false, false, false, false]);
assert.deepEqual(addedInPatch("@@ -1,3 +1,4 @@ class A\n one\n-two\n+TWO\n+three\n four\n\\ No newline at end of file\n@@ -20 +22 @@\n-x\n+y"), [{ line: 2, text: "TWO" }, { line: 3, text: "three" }, { line: 22, text: "y" }]);
assert.deepEqual(
  addedInLog("commit 1\n\ndiff --cc a.ts\nindex 1,2..3\n--- a/a.ts\n+++ b/a.ts\n@@@ -1,1 -1,1 +1,3 @@@\n+ theirs\n +ours\n++merged\n"),
  [{ path: "a.ts", lines: [{ line: 3, text: "merged" }] }],
  "of a merge only the line neither side had",
);
assert.deepEqual(addedInLog("commit 1\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+++ b/fake\n"), [{ path: "x", lines: [{ line: 1, text: "++ b/fake" }] }], "an added line that looks like a header");

// --- a pull request's files, from GitHub
const base64 = (text: string) => ({ encoding: "base64", content: Buffer.from(text).toString("base64") });
const asked: string[] = [];
const PULLS: Record<string, unknown[]> = {
  "1": [{ filename: "src/a.ts", status: "modified", sha: "s1", additions: 1, deletions: 0, patch: `@@ -4,0 +5 @@\n+const k = "${GITHUB}";` }],
  "2": [
    { filename: "ok.ts", status: "modified", sha: "s2", additions: 1, deletions: 1, patch: `@@ -1 +1 @@\n-const k = "${GITHUB}";\n+const k = env.K;` },
    { filename: "old.ts", status: "removed", sha: "s3", additions: 0, deletions: 1, patch: `@@ -1 +0,0 @@\n-${GITHUB}` },
    { filename: "logo.png", status: "added", sha: "s4", additions: 0, deletions: 0 },
    { filename: "bun.lock", status: "modified", sha: "clean", additions: 9000, deletions: 1 },
  ],
  "3": [
    { filename: "big.ts", status: "added", sha: "leaky", additions: 3, deletions: 0, patch: "@@ -0,0 +1 @@\n+one" },
    { filename: "huge.csv", status: "added", sha: "too-big", additions: 5, deletions: 0 },
    { filename: ".env", status: "added", sha: "s5", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+A=1" },
  ],
};
const server = await serve(0, async (request) => {
  const { pathname } = new URL(request.url);
  asked.push(pathname);
  const files = /\/pulls\/(\d)\/files$/.exec(pathname);
  if (files) return Response.json(PULLS[files[1]!]);
  if (pathname.endsWith("/git/blobs/clean")) return Response.json(base64("nothing here\n"));
  if (pathname.endsWith("/git/blobs/leaky")) return Response.json(base64(`one\ntwo\n${GITHUB}\n`));
  return Response.json({ message: "This blob is too large" }, { status: 403 });
});

const dir = mkdtempSync(join(tmpdir(), "secret-scan-"));
try {
  const client = pullsClient({ api: `http://localhost:${server.port}`, tokens: { get: async () => "stub", evict: () => {} } });
  const changes = (n: number) => client.pullChanges(`https://github.com/o/r/pull/${n}`);
  const first = await changes(1);
  assert.match(first.secrets.found!, /adds what looks like a secret: a GitHub token in src\/a\.ts:5\./);
  assert.ok(!JSON.stringify(first).includes(GITHUB), "the token goes nowhere");
  assert.deepEqual(first.files, [{ path: "src/a.ts", additions: 1, deletions: 0 }], "and the files carry no diff");
  assert.deepEqual((await changes(2)).secrets, { found: null, unread: null }, "taking a secret out is fine, and a diff GitHub left out is read as a whole file");
  await changes(2);
  assert.equal(asked.filter((p) => p.endsWith("/blobs/clean")).length, 1, "once");
  const third = (await changes(3)).secrets;
  assert.match(third.found!, /a \.env file in \.env, a GitHub token in big\.ts:3\./, "a diff cut short is made up for too");
  assert.match(third.unread!, /couldn't look for secrets in huge\.csv\./);

  // --- the push hook, in a clone with a worktree, as T3 makes one
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const env = { ...process.env, PROJECTHUB_FACTORY_CONFIG: join(dir, "none.json"), SHOP_KEY: "correct-horse-9" };
  const push = (cwd: string, ...args: string[]) => {
    const { status, stderr } = spawnSync("git", ["-C", cwd, "push", "-q", ...args], { encoding: "utf8", env });
    return { ok: status === 0, stderr };
  };
  const origin = join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const clone = join(dir, "a clone");
  execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore" });
  git(clone, "checkout", "-q", "-B", "main");
  mkdirSync(join(clone, ".factory"));
  writeFileSync(join(clone, ".factory/setup.json"), JSON.stringify({ setup: [], checks: { test: "true" }, env: [{ name: "SHOP_KEY", purpose: "", required: true }] }));
  writeFileSync(join(clone, "old.ts"), `${GITHUB}\n`);
  git(clone, "add", "-A");
  git(clone, "commit", "-qm", "base");
  git(clone, "push", "-q", "origin", "main");
  assert.equal(await installPushCheck(localHost, clone, localScanner()), "installed");
  assert.equal(await installPushCheck(localHost, clone, localScanner()), "current");
  const hook = join(clone, ".git/hooks/pre-push");
  assert.ok(!readFileSync(hook, "utf8").includes("\r"), "sh takes no CRLF");

  const tree = join(dir, "tree");
  git(clone, "worktree", "add", "-q", "-b", "factory/T-1", tree, "origin/main");
  const commit = (text: string, message = "change") => {
    appendFileSync(join(tree, "b.ts"), `${text}\n`);
    git(tree, "add", "-A");
    git(tree, "commit", "-qm", message);
  };
  commit("fine");
  const clean = push(tree, "origin", "factory/T-1");
  assert.ok(clean.ok, `what the base already holds stops nobody: ${clean.stderr}`);
  commit("key = 'correct-horse-9'");
  writeFileSync(join(tree, "b.ts"), "fine\n");
  git(tree, "commit", "-qam", "take it out again");
  const refused = push(tree, "origin", "factory/T-1");
  assert.ok(!refused.ok, "a secret in an earlier commit is still pushed, so it is refused");
  assert.match(refused.stderr, /factory-secrets: found the value of SHOP_KEY in b\.ts:2/);
  assert.ok(!refused.stderr.includes("correct-horse"), "without the value");
  assert.equal(git(origin, "rev-parse", "factory/T-1"), git(tree, "rev-parse", "HEAD~2"), "origin has none of it");
  git(tree, "reset", "-q", "--hard", "HEAD~2");
  commit(`k = "${GITHUB}"`);
  assert.ok(!push(tree, "origin", "HEAD:refs/heads/factory/T-1").ok, "whatever the local name");
  assert.ok(!push(tree, "origin", "HEAD:refs/heads/factory-salvage/agent-1").ok, "nor may a cleanup save it to GitHub");
  assert.ok(push(tree, "origin", "HEAD:refs/heads/someone/own").ok, "a person's own branch is theirs");
  git(tree, "push", "-q", "origin", ":someone/own");
  git(tree, "reset", "-q", "--hard", "HEAD~1");
  assert.ok(push(tree, "origin", ":factory/T-1").ok, "a deletion sends nothing");

  // Not being able to look is no permission.
  writeFileSync(hook, readFileSync(hook, "utf8").replace(localScanner(), '"/no/such/program"'));
  assert.ok(!push(tree, "origin", "factory/T-1").ok, "a scanner that is gone refuses");
  assert.equal(await installPushCheck(localHost, clone, localScanner()), "installed", "and the next launch mends it");

  // Someone's own hooks stay.
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  chmodSync(hook, 0o755);
  assert.deepEqual(await installPushCheck(localHost, clone, localScanner()), { skipped: "it has a pre-push hook of its own" });
  assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\nexit 0\n");
  rmSync(hook);
  git(clone, "config", "core.hooksPath", ".husky/_");
  const logged: unknown[] = [];
  await checkPushes(localHost, "o/r", clone, localScanner(), (event, detail) => logged.push([event, detail]));
  await checkPushes(localHost, "o/r", join(dir, "nowhere"), localScanner(), (event) => logged.push(event));
  assert.deepEqual(logged, [["push-check:skipped", { repo: "o/r", reason: "its git hooks live elsewhere (core.hooksPath)" }], "push-check:failed"], "neither holds a launch up");
  assert.ok(!existsSync(hook));

  // Without the hook, the command the playbook names says the same.
  commit(`k = "${GITHUB}"`);
  const scan = spawnSync(process.execPath, [join(import.meta.dirname, "../hooks/secrets.ts")], { cwd: tree, encoding: "utf8", env });
  assert.deepEqual([scan.status, /a GitHub token in b\.ts:2/.test(scan.stderr)], [1, true], scan.stderr);
  assert.equal(spawnSync(process.execPath, [join(import.meta.dirname, "../hooks/secrets.ts")], { cwd: dir, encoding: "utf8", env }).status, 2, "outside a repository it couldn't look");

  console.log("secret-scan regressions passed");
} finally {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
}
