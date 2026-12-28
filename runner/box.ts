import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { boxApi, type BoxApi } from "../lib/box-api";
import { boxHost } from "../lib/box-host";
import { boxIdOf } from "../lib/box-job";
import { BOX_BUNDLES, BOX_HOME, boxPaths } from "../lib/box-setup";
import type { JobHost } from "../lib/host";
import { readRelease, RUNNER_ROOT } from "../lib/release";
import { checkoutPlaybooks, PLAYBOOK_FILES } from "../lib/sandbox";

const execFileAsync = promisify(execFile);

/** A Box runs Claude Code only; this is the driver a harness must have to run in one. */
export const BOX_DRIVER = "claudeAgent";

let client: { key: string; api: BoxApi } | null = null;
let bundles: Promise<Record<(typeof BOX_BUNDLES)[number], string>> | null = null;

/** What a Box launch reads from this machine; regressions replace any of it. */
export const boxRuntime = {
  apiKey: (): string | undefined => process.env.UPSTASH_BOX_API_KEY || undefined,
  api: (): BoxApi => {
    const key = boxRuntime.apiKey();
    if (!key) throw new Error("there is no UPSTASH_BOX_API_KEY");
    if (client?.key !== key) client = { key, api: boxApi({ apiKey: key }) };
    return client.api;
  },
  /** The factory's hook and MCP bundles; built once per runner process, since a downloaded runner has them already. */
  bundles: () => (bundles ??= buildBundles()),
  playbooks: (): Record<string, string> => Object.fromEntries(PLAYBOOK_FILES.map((file) => [file, readFileSync(join(checkoutPlaybooks(), file), "utf8")])),
  log: (event: string, detail: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...detail })),
};

async function buildBundles() {
  let dir: string | undefined;
  try {
    // A downloaded factory-runner carries these bundled already, by the same command.
    if (!readRelease()) {
      dir = mkdtempSync(join(tmpdir(), "factory-box-bundle-"));
      await execFileAsync("bun", ["build", ...BOX_BUNDLES, "--target=bun", "--root", ".", "--outdir", dir, "--entry-naming", "[dir]/[name].ts"], { cwd: RUNNER_ROOT });
    }
    const from = dir ?? RUNNER_ROOT;
    return Object.fromEntries(BOX_BUNDLES.map((file) => [file, readFileSync(join(from, file), "utf8")])) as Record<(typeof BOX_BUNDLES)[number], string>;
  } catch (error) {
    bundles = null;
    throw error;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The host of a job whose sandbox_id is `box:<id>`. */
export const boxHostFor = (sandboxId: string) => boxHost(boxIdOf(sandboxId), boxRuntime.api());

/** Replaces the repo token in a box; the credential helper and the gh wrapper read it from this one file. */
export async function writeBoxGithubToken(host: JobHost, token: string) {
  const path = boxPaths(BOX_HOME).githubToken;
  await host.writeFile(path, token);
  await host.run("chmod", ["600", path], { timeoutMs: 30_000 });
}
