import { appendFileSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// T3 and Claude Code for scripts/runner-file-check.ts: one compiled program under both names, which
// writes down how it was called.

const name = basename(process.execPath).replace(/\.exe$/, "");
// T3's launcher on Windows passes the script it starts.
const args = process.argv.slice(2).filter((arg) => !arg.endsWith("t3.js"));
const starting = name === "t3" && args[0] === "thread" && args[1] === "start";
const input = starting ? readFileSync(0, "utf8") : undefined;
appendFileSync(join(dirname(process.execPath), "calls.jsonl"), `${JSON.stringify({ name, args, input })}\n`);
if (starting) console.log(JSON.stringify({ threadId: "thread-1" }));
else if (args[1] === "show") console.log(JSON.stringify({ thread: { branch: null, worktreePath: null } }));
else console.log("[]");
