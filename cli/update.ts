import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { isWindows } from "../lib/platform";
import { programPath, type Release } from "../lib/release";
import { assetName } from "./assets";
import { swapIn } from "./files";

/** release.json among a release's downloads; .github/workflows/release.yml publishes what scripts/release-manifest.ts writes. */
const manifestSchema = z.object({ version: z.string().min(1), commit: z.string().min(1), files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)) });

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

async function get(url: string, timeoutMs: number) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res;
}

/** Puts the latest release's program in this one's place; false when this is the latest already. */
export async function update(current: Release): Promise<boolean> {
  // FACTORY_RELEASES_URL points a test at releases of its own.
  const base = process.env.FACTORY_RELEASES_URL ?? `https://github.com/${current.repo}/releases/latest/download`;
  const latest = manifestSchema.parse(await (await get(`${base}/release.json`, 30_000)).json());
  if (latest.commit === current.commit) {
    console.log(`factory-runner ${current.version} is the latest release`);
    return false;
  }
  const asset = assetName();
  const expected = latest.files[asset];
  if (!expected) throw new Error(`release ${latest.version} has no ${asset}`);
  console.log(`downloading ${latest.version}`);
  const bytes = Buffer.from(await (await get(`${base}/${asset}`, DOWNLOAD_TIMEOUT_MS)).arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`the download of ${asset} is not what release ${latest.version} lists, so nothing was changed; try again`);

  const next = join(dirname(programPath()), `factory-runner.next${isWindows ? ".exe" : ""}`);
  try {
    writeFileSync(next, bytes, { mode: 0o755 });
    // One that can't start here must not take the place of one that can.
    const says = execFileSync(next, ["version"], { encoding: "utf8", timeout: 60_000, windowsHide: true });
    if (!says.includes(latest.commit)) throw new Error(`the download says it is ${says.trim()}, not ${latest.commit}`);
    swapIn(next, programPath());
  } finally {
    rmSync(next, { force: true });
  }
  console.log(`updated ${current.version} to ${latest.version}`);
  return true;
}
