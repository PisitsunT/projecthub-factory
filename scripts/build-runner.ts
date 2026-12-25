import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { assetName } from "../cli/assets";
import { COMMANDS } from "../cli/commands";
import { slashed } from "../lib/platform";
import { RUNNER_ROOT, type Release } from "../lib/release";
import { IMAGE_BUNDLES } from "../lib/sandbox";

// Builds factory-runner, the runner as one file (cli/main.ts), for the system this runs on:
//   bun scripts/build-runner.ts [--out dist] [--version v] [--commit sha] [--target bun-linux-x64-baseline]
// Each entry point is bundled at its own path, and those files and the playbooks travel inside the
// program. The bundles for Modal sandboxes are among them, so a runner can build that image too.

const { values } = parseArgs({ options: { out: { type: "string", default: "dist" }, version: { type: "string", default: "dev" }, commit: { type: "string" }, target: { type: "string" } } });

const git = (...args: string[]) => execFileSync("git", args, { cwd: RUNNER_ROOT, encoding: "utf8" }).trim();
const bun = (...args: string[]) => execFileSync(process.execPath, args, { cwd: RUNNER_ROOT, stdio: ["ignore", "ignore", "inherit"] });

const repo = process.env.GITHUB_REPOSITORY ?? /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(git("remote", "get-url", "origin"))?.[1];
if (!repo) throw new Error("origin is not on GitHub; set GITHUB_REPOSITORY to the owner/name that publishes the releases");
const release: Release = { version: values.version, commit: values.commit ?? git("rev-parse", "HEAD"), repo };

const work = mkdtempSync(join(tmpdir(), "factory-runner-"));
try {
  const entries = [...new Set<string>([...Object.values(COMMANDS).map((c) => c.entry), ...IMAGE_BUNDLES])];
  const bundles = join(work, "bundles");
  // One at a time: bundled together, Bun 1.4.4 leaves out a part of zod that mcp/factory-report.ts needs.
  for (const entry of entries) bun("build", entry, "--target=bun", "--root", ".", "--outdir", bundles, "--entry-naming", "[dir]/[name].ts");
  const files: Record<string, string> = {};
  const pack = (dir: string, base: string) => {
    for (const file of readdirSync(dir, { withFileTypes: true, recursive: true })) {
      if (!file.isFile()) continue;
      const path = join(file.parentPath, file.name);
      files[slashed(relative(base, path)).replaceAll("\\", "/")] = readFileSync(path, "utf8");
    }
  };
  pack(bundles, bundles);
  pack(join(RUNNER_ROOT, "playbooks"), RUNNER_ROOT);
  writeFileSync(join(work, "files.gz"), gzipSync(JSON.stringify(files)));

  writeFileSync(
    join(work, "entry.ts"),
    `import files from "./files.gz" with { type: "file" };
import { main } from ${JSON.stringify(slashed(join(RUNNER_ROOT, "cli/main.ts")))};
await main({ ...${JSON.stringify(release)}, files });
`,
  );
  mkdirSync(values.out, { recursive: true });
  const program = resolve(values.out, assetName());
  // Without these it would read the .env and bunfig.toml of whichever folder a hook runs in.
  bun("build", join(work, "entry.ts"), "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", ...(values.target ? [`--target=${values.target}`] : []), "--outfile", program);
  console.log(program);
} finally {
  rmSync(work, { recursive: true, force: true });
}
