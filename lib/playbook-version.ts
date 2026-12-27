import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutPlaybooks } from "./sandbox";
import type { TaskKind } from "./task-kinds";

// Which playbooks a job's thread was told to follow, as one short hash recorded when it launches.
// The factory playbook comes from where the thread runs (this checkout, or the sandbox image, whose
// version playbooksVersion in lib/sandbox.ts names), and the kind's playbook rides in the launch
// message from this checkout (lib/playbook.ts), so the version is both together. Edit either and
// the next job reads as another version.

export const VERSION_LENGTH = 12;

/** Reads a playbook by its path under playbooks/, such as `factory.md` or `kinds/bug.md`. */
export type ReadPlaybook = (path: string) => string;

export const readCheckout: ReadPlaybook = (path) => readFileSync(join(checkoutPlaybooks(), path), "utf8");

/** `factory` is the version of the factory playbook the thread reads; undefined when the image records none. */
export function launchVersion(factory: string | undefined, kind: TaskKind | null | undefined, read: ReadPlaybook = readCheckout) {
  const text = kind ? read(`kinds/${kind}.md`).trim() : "";
  return createHash("sha256").update(`${factory ?? ""}\0${kind ?? ""}\0${text}`).digest("hex").slice(0, VERSION_LENGTH);
}
