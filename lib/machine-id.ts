import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { promisify } from "node:util";
import { isLinux, isWindows } from "./platform";

// Which machine this is. Apart from the runner's config, so scripts/connect-machine.ts can say it
// on a machine that has none yet.

const run = promisify(execFile);
const text = async (cmd: string, args: string[]) => (await run(cmd, args, { timeout: 5_000 })).stdout;

export type Machine = { id: string; name: string; idFrom: "config" | "ioreg" | "registry" | "machine-id" | "hostname" };

/**
 * A Linux machine's id from the text of /etc/machine-id. systemd asks that the file's own value stay
 * on the machine, so this is a hash of it, written like the other systems' ids.
 */
export function linuxMachineId(text: string) {
  const id = text.trim();
  if (!/^[0-9a-f]{32}$/.test(id)) return undefined;
  return createHash("sha256").update(`projecthub-factory:${id}`).digest("hex").slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/** Falls back to the host name when the system's id can't be read, so the runner starts instead of crash-looping. */
export async function identify(override?: string, machineIdPath = "/etc/machine-id"): Promise<Machine> {
  const name = (await text("scutil", ["--get", "ComputerName"]).then((out) => out.trim(), () => "")) || hostname();
  if (override) return { id: override, name, idFrom: "config" };
  if (isLinux) {
    const id = linuxMachineId(await readFile(machineIdPath, "utf8").catch(() => ""));
    return id ? { id, name, idFrom: "machine-id" } : { id: `hostname:${hostname()}`, name, idFrom: "hostname" };
  }
  const uuid = await text("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]).then(
    (out) => /"IOPlatformUUID" = "([^"]+)"/.exec(out)?.[1],
    () => undefined,
  );
  if (uuid) return { id: uuid, name, idFrom: "ioreg" };
  const guid = isWindows
    ? await text("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"]).then(
        (out) => /MachineGuid\s+REG_SZ\s+([\w-]+)/.exec(out)?.[1],
        () => undefined,
      )
    : undefined;
  return guid ? { id: guid, name, idFrom: "registry" } : { id: `hostname:${hostname()}`, name, idFrom: "hostname" };
}
