import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { isWindows } from "../lib/platform";
import { RELEASE_FILE, type Release } from "../lib/release";

/** A release and the path of the packed files inside the program, as scripts/build-runner.ts writes them. */
export type Build = Release & { files: string };

/** Another process may hold the file for a moment on Windows, which then refuses the rename. */
function replace(from: string, to: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!isWindows || attempt === 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

function writeWhole(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const next = `${path}.${process.pid}.next`;
  writeFileSync(next, text);
  replace(next, path);
}

/** Writes the release's files over an earlier one's, each in one step, since hooks may be running them. The release's name goes last. */
export function unpack({ files, version, commit, repo }: Build, root: string) {
  const packed = JSON.parse(gunzipSync(readFileSync(files)).toString("utf8")) as Record<string, string>;
  for (const [path, text] of Object.entries(packed)) writeWhole(join(root, path), text);
  writeWhole(join(root, RELEASE_FILE), `${JSON.stringify({ version, commit, repo }, null, 2)}\n`);
}

/** Puts a new program at `program`. Windows doesn't replace one that runs but lets it be renamed, so the old one steps aside until nothing runs it. */
export function swapIn(next: string, program: string) {
  chmodSync(next, 0o755);
  if (!isWindows) return renameSync(next, program);
  const aside = `${basename(program)}.old-`;
  for (const name of readdirSync(dirname(program))) {
    if (!name.startsWith(aside)) continue;
    try {
      rmSync(join(dirname(program), name));
    } catch {
      // Still running; the next update tries again.
    }
  }
  if (!existsSync(program)) return replace(next, program);
  const old = join(dirname(program), `${aside}${Date.now()}`);
  replace(program, old);
  try {
    replace(next, program);
  } catch (error) {
    replace(old, program);
    throw error;
  }
}
