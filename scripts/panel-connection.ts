import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CONFIG_PATH } from "../lib/config";
import { MACHINE_HEADER, reportToken } from "../lib/machine-key";
import { decode } from "../lib/runner-api/codec";
import type { OutputOf } from "../lib/runner-api/ops";

// How scripts/connect-machine.ts and scripts/setup-machine.ts sign this machine in to the panel and
// keep its key.

export type RawConfig = { ingestUrl?: string; panelUrl?: string; machineKey?: string; factory?: { machineId?: string; repos?: string[]; cloneReposInto?: string; repoFolders?: Record<string, string> } & Record<string, unknown> } & Record<string, unknown>;

export const readRawConfig = () => (existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {}) as RawConfig;

/** A fresh file renamed over the old one, so the key is never readable by others or half written. */
export function writeRawConfig(config: RawConfig) {
  const dir = dirname(CONFIG_PATH);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(CONFIG_PATH)}.${randomBytes(4).toString("hex")}`);
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, CONFIG_PATH);
}

export function panelOrigin(address: string) {
  const panel = new URL(address);
  if (panel.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(panel.hostname)) throw new Error(`${panel.origin} is not an https address, and the key must not travel in the open`);
  return panel.origin;
}

/** The panel answered, and not with yes. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Signs in with the key once and learns where to report to; throws Refused with the panel's reason. */
export async function hello(origin: string, key: string, machineId: string): Promise<OutputOf<"machine.hello">> {
  const res = await fetch(`${origin}/api/runner/machine.hello`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, [MACHINE_HEADER]: machineId },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.text();
  if (res.ok) return decode(body) as OutputOf<"machine.hello">;
  let reason = `${origin} answered ${res.status}`;
  try {
    reason = (decode(body) as { error?: string }).error ?? reason;
  } catch {
    // Not the panel's own answer; the status says enough.
  }
  throw new Refused(reason, res.status);
}

/** Keeps a key the panel accepted, with what the runner needs beside it. */
export function saveKey(key: string, origin: string, ingestUrl: string | null | undefined) {
  if (!ingestUrl) throw new Error("the panel doesn't know the ingest URL; set NEON_FUNCTION_INGEST_BASE_URL there, or run connect with --ingest <url>");
  writeRawConfig({ ...readRawConfig(), ingestUrl, secret: reportToken(key), machineKey: key, panelUrl: origin });
}
