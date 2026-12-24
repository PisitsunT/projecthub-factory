import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { SHIM_DIR, shimFiles } from "../lib/target-wiring";

/** Writes the file when its content differs, and says which it was. */
export function write(path: string, content: string) {
  if (existsSync(path) && readFileSync(path, "utf8") === content) {
    console.log(`unchanged ${path}`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  console.log(`wrote     ${path}`);
}

/** Points this machine's shims, which every wired repo runs, at a factory checkout. */
export function writeShims(root: string) {
  for (const [name, content] of Object.entries(shimFiles(root))) write(join(homedir(), SHIM_DIR, name), content);
}
