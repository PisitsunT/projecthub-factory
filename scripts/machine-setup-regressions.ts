import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mintHere, minting } from "../lib/github/app";
import { connectCode, hashesOf, newMachineKey, readCode } from "../lib/machine-key";
import { isWindows, parseT3Launcher, t3Places } from "../lib/platform";
import { downloadUrl, setupPs1, setupSh } from "../lib/setup-script";

// What sets a machine up, without a panel or a database. scripts/runner-file-check.ts runs the whole
// of it with the real program.

// T3's two launchers for Windows.
assert.deepEqual(parseT3Launcher('@echo off\r\nset "T3_MODE=cli"\r\n"C:\\T3\\t3.exe" "C:\\T3\\cli.mjs" %*\r\n', {}), { command: "C:\\T3\\t3.exe", args: ["C:\\T3\\cli.mjs"], env: { T3_MODE: "cli" } });
assert.deepEqual(parseT3Launcher('@echo off\r\n"C:\\Users\\a b\\t3.exe" %*\r\n', {}), { command: "C:\\Users\\a b\\t3.exe", args: [], env: {} }, "the command line installer's starts the program alone");
assert.equal(parseT3Launcher('@"%~dp0\\t3.exe" %*', {}), undefined, "a path cmd.exe has to work out is not guessed at");
const dir = mkdtempSync(join(tmpdir(), "machine-setup-"));
try {
  const [app, cli] = t3Places(dir);
  assert.ok(app !== cli && [app, cli].every((path) => path.startsWith(dir) && path.endsWith(isWindows ? "t3.cmd" : "t3")));

  // Whose key a token is made with.
  const kept = { ...minting };
  try {
    const repo = "smoke/app";
    minting.app = async () => ({ token: "own", expiresAt: 0 });
    minting.panel = undefined;
    assert.equal((await mintHere(repo, false)).token, "own", "the panel has no other panel to ask");
    minting.panel = async () => ({ token: "panel's", expiresAt: 0 });
    assert.equal((await mintHere(repo, true)).token, "own", "a machine with the App's key signs for itself");
    assert.equal((await mintHere(repo, false)).token, "panel's", "and one without asks the panel");
  } finally {
    Object.assign(minting, kept, { panel: kept.panel });
  }

  // The code both sides show.
  const { key_hash } = hashesOf(newMachineKey());
  const code = connectCode(key_hash);
  assert.match(code, /^[^AEIOU\W]{4}-[^AEIOU\W]{4}$/);
  assert.equal(connectCode(key_hash), code);
  assert.equal(readCode(` ${code.toLowerCase().replace("-", " ")} `), code, "typed by hand it still counts");

  // The scripts the panel serves.
  assert.equal(downloadUrl({ VERCEL_GIT_REPO_OWNER: "a", VERCEL_GIT_REPO_SLUG: "b" }), "https://github.com/a/b/releases/latest/download");
  const odd = { panel: "https://it's.example/$(id)`id`", downloads: "https://example.com/d" };
  const sh = setupSh(odd);
  const ps1 = setupPs1(odd);
  assert.ok(sh.includes("panel='https://it'\\''s.example/$(id)`id`'") && ps1.includes("$panel = 'https://it''s.example/$(id)`id`'"), "an address is only ever text");
  assert.match(ps1, /^[\t\n\r -~]*$/, "Windows PowerShell reads a script without a charset as something other than UTF-8");
  const files = { sh: join(dir, "s", "setup.sh"), ps1: join(dir, "s", "setup.ps1") };
  mkdirSync(dirname(files.sh));
  writeFileSync(files.sh, sh);
  writeFileSync(files.ps1, ps1);
  const check = isWindows
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$e = $null; [void][Management.Automation.Language.Parser]::ParseFile($env:SCRIPT, [ref]$null, [ref]$e); $e; exit $e.Count"], { encoding: "utf8", env: { ...process.env, SCRIPT: files.ps1 } })
    : spawnSync("/bin/sh", ["-n", files.sh], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("machine setup regressions passed");
