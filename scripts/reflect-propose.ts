import { readFileSync } from "node:fs";
import { checkReport, packetKeys, taskDraft } from "../lib/reflect-proposals";

// Reads files and prints; files nothing and touches no database:
//   bun scripts/reflect-propose.ts --report REPORT.md --packet PACKET.md
// Lists the proposals in a reflect report that pass the checks, each as the task to file in New job
// (repository projecthub-factory), and the ones refused with why. The owner files the tasks.

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const reportPath = option("--report");
const packetPath = option("--packet");
if (!reportPath || !packetPath) {
  console.error("usage: bun scripts/reflect-propose.ts --report REPORT.md --packet PACKET.md");
  process.exit(2);
}

const checked = checkReport(readFileSync(reportPath, "utf8"), packetKeys(readFileSync(packetPath, "utf8")));
if ("error" in checked) {
  console.error(checked.error);
  process.exit(1);
}

console.log(`${checked.accepted.length} proposal${checked.accepted.length === 1 ? "" : "s"} to file, ${checked.rejected.length} refused.`);
for (const [i, proposal] of checked.accepted.entries()) {
  const task = taskDraft(proposal);
  console.log(`\n=== Task ${i + 1}: ${task.title}\nKind: ${task.kind}\nRepository: projecthub-factory\nDone when:\n${task.doneWhen}\n\nDescription:\n${task.description}`);
}
for (const { title, reasons } of checked.rejected) {
  console.log(`\n--- Refused: ${title}`);
  for (const reason of reasons) console.log(`  - ${reason}`);
}
