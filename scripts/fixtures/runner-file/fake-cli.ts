import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

// T3, Claude Code and the GitHub CLI for scripts/runner-file-check.ts: one compiled program under
// each name, which writes down how it was called.

const name = basename(process.execPath).replace(/\.exe$/, "");
// T3's launcher on Windows passes the script it starts.
const args = process.argv.slice(2).filter((arg) => !arg.endsWith("t3.js"));
const called = [name, ...args].join(" ");
const starting = called.startsWith("t3 thread start");
const input = starting ? readFileSync(0, "utf8") : undefined;
const calls = join(dirname(process.execPath), "calls.jsonl");
const before = existsSync(calls) ? readFileSync(calls, "utf8") : "";
appendFileSync(calls, `${JSON.stringify({ name, args, input })}\n`);

if (starting) console.log(JSON.stringify({ threadId: "thread-1" }));
else if (args[1] === "show") console.log(JSON.stringify({ thread: { branch: null, worktreePath: null } }));
else if (called === "claude auth status") console.log(JSON.stringify({ loggedIn: true }));
else if (called === "claude plugin list --json") console.log(before.includes('"plugin","install"') ? '[{"id":"pstack@pstack-claude","enabled":true}]' : "[]");
else if (called === "gh api user") console.log(JSON.stringify({ login: "smoke", id: 7 }));
else if (called === "t3 service install") {
  // As a running T3 does; the check names a process that is alive.
  const userdata = join(homedir(), ".t3", "userdata");
  mkdirSync(userdata, { recursive: true });
  writeFileSync(join(userdata, "server-runtime.json"), JSON.stringify({ pid: Number(process.env.CHECK_PID), serverVersion: "0" }));
} else console.log("[]");
