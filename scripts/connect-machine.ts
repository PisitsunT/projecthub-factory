import { parseArgs } from "node:util";
import { CONFIG_PATH } from "../lib/config";
import { identify } from "../lib/machine-id";
import { isMachineKey } from "../lib/machine-key";
import { panelUrl } from "../lib/panel-url";
import { commandText, loadEnvFiles } from "../lib/release";
import { hello, panelOrigin, readRawConfig, saveKey } from "./panel-connection";
import { readSecret } from "./read-secret";

// Gives this machine its own access to the factory by hand: prints the machine ID, asks for the key
// the panel's Machines page made for it, checks the key with the panel and saves it to the runner's
// config (mode 600). Run it again with a new key to replace one. scripts/setup-machine.ts connects a
// machine without a key to paste.
//   bun scripts/connect-machine.ts [--panel https://<panel>] [--ingest https://<function>/ingest]

async function connect() {
  const { values: args } = parseArgs({ options: { panel: { type: "string" }, ingest: { type: "string" } } });
  loadEnvFiles();
  const saved = readRawConfig();
  const origin = panelOrigin(args.panel ?? saved.panelUrl ?? panelUrl());

  const machine = await identify(saved.factory?.machineId);
  console.log(`machine ID ${machine.id} (${machine.name})\nPress New key for it on ${origin}/machines. A machine that isn't listed there is added by: ${commandText("setup", "setup-machine.ts")}`);
  const key = (await readSecret("Paste its key")).trim();
  if (!isMachineKey(key)) throw new Error("that is not a machine key; it starts with pfm_ and the panel shows it once");

  const { ingestUrl } = await hello(origin, key, machine.id);
  saveKey(key, origin, args.ingest ?? saved.ingestUrl ?? ingestUrl);
  console.log(`connected ${machine.name}; saved its key to ${CONFIG_PATH}`);

  const leftover = ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "NEON_REALTIME_SECRET"].filter((name) => process.env[name]);
  if (leftover.length > 0) console.log(`The runner no longer needs ${leftover.join(", ")}. Keep them somewhere safe for database work, and remove them from this machine's .env.local.`);
}

try {
  await connect();
  process.exit(0);
} catch (error) {
  console.error(`not connected: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
