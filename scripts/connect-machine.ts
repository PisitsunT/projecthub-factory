import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { CONFIG_PATH } from "../lib/config";
import { identify } from "../lib/machine-id";
import { isMachineKey, MACHINE_HEADER, reportToken } from "../lib/machine-key";
import { panelUrl } from "../lib/panel-url";
import { decode } from "../lib/runner-api/codec";
import type { OutputOf } from "../lib/runner-api/ops";
import { readSecret } from "./read-secret";

// Gives this machine its own access to the factory: prints the machine ID, asks for the key the
// panel's Machines page made for it, checks the key with the panel and saves it to the runner's
// config (mode 600). Run it again with a new key to replace one.
//   bun scripts/connect-machine.ts [--panel https://<panel>] [--ingest https://<function>/ingest]

type RawConfig = { ingestUrl?: string; panelUrl?: string; factory?: { machineId?: string } };

async function connect() {
  const { values: args } = parseArgs({ options: { panel: { type: "string" }, ingest: { type: "string" } } });
  const env = join(import.meta.dirname, "../.env.local");
  if (existsSync(env)) process.loadEnvFile(env);
  const saved = (existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {}) as RawConfig;
  const panel = new URL(args.panel ?? saved.panelUrl ?? panelUrl());
  if (panel.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(panel.hostname)) throw new Error(`${panel.origin} is not an https address, and the key must not travel in the open`);

  const machine = await identify(saved.factory?.machineId);
  console.log(`machine ID ${machine.id} (${machine.name})\nAdd it on ${panel.origin}/machines, or press New key there if it is listed already.`);
  const key = (await readSecret("Paste its key")).trim();
  if (!isMachineKey(key)) throw new Error("that is not a machine key; it starts with pfm_ and the panel shows it once");

  const res = await fetch(`${panel.origin}/api/runner/machine.hello`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, [MACHINE_HEADER]: machine.id },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.text();
  if (!res.ok) {
    let reason = `${panel.origin} answered ${res.status}`;
    try {
      reason = (decode(body) as { error?: string }).error ?? reason;
    } catch {
      // Not the panel's own answer; the status says enough.
    }
    throw new Error(reason);
  }
  const hello = decode(body) as OutputOf<"machine.hello">;
  const ingestUrl = args.ingest ?? saved.ingestUrl ?? hello.ingestUrl;
  if (!ingestUrl) throw new Error("the panel doesn't know the ingest URL; set NEON_FUNCTION_INGEST_BASE_URL there, or pass --ingest <url>");

  // A fresh file renamed over the old one, so the key is never readable by others or half written.
  const dir = dirname(CONFIG_PATH);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(CONFIG_PATH)}.${randomBytes(4).toString("hex")}`);
  writeFileSync(temp, `${JSON.stringify({ ...saved, ingestUrl, secret: reportToken(key), machineKey: key, panelUrl: panel.origin }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, CONFIG_PATH);
  console.log(`connected ${machine.name}; saved its key to ${CONFIG_PATH}`);

  const leftover = ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "NEON_REALTIME_SECRET"].filter((name) => process.env[name]);
  if (leftover.length > 0) console.log(`The runner no longer needs ${leftover.join(", ")}. Keep them somewhere safe for database work, and remove them from ${env}.`);
}

try {
  await connect();
  process.exit(0);
} catch (error) {
  console.error(`not connected: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
