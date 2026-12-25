import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Writes release.json beside a release's programs: what `factory-runner update` compares itself
// with, and the SHA-256 each download must have.
//   bun scripts/release-manifest.ts <folder> <version> <commit>

const [dir, version, commit] = process.argv.slice(2);
if (!dir || !version || !commit) throw new Error("usage: bun scripts/release-manifest.ts <folder> <version> <commit>");
const programs = readdirSync(dir).filter((name) => name.startsWith("factory-runner-"));
if (programs.length === 0) throw new Error(`${dir} holds no factory-runner program`);
const files = Object.fromEntries(programs.sort().map((name) => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")]));
writeFileSync(join(dir, "release.json"), `${JSON.stringify({ version, commit, files }, null, 2)}\n`);
