import { BoxApiError, type BoxApi } from "./box-api";
import type { ExecError, ExecOptions } from "./exec";
import { HostGoneError, type JobHost } from "./host";

// Runner only. A JobHost whose commands run in an Upstash Box, as modalHost does for Modal.
// Box's exec takes an argv and gives back output and an exit code once the command ends, so everything
// the JobHost shape allows (cwd, stdin, env, a deadline) is built from `sh -c` here.

/** One argument as a single-quoted word, safe in any POSIX shell. */
export const shellQuote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * The script a run executes. Input travels base64 so it needs no escaping and never shows in argv
 * listings; env entries are set for the command alone.
 */
export function commandScript(command: string, args: string[], { input, cwd, env }: Pick<ExecOptions, "input" | "cwd" | "env"> = {}) {
  const envWords = Object.entries(env ?? {}).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`not an environment variable name: ${name}`);
    return `${name}=${shellQuote(value)}`;
  });
  const program = [...(envWords.length > 0 ? ["env", ...envWords] : []), shellQuote(command), ...args.map(shellQuote)].join(" ");
  const piped = input === undefined ? `${program} < /dev/null` : `printf %s ${shellQuote(Buffer.from(input).toString("base64"))} | base64 -d | ${program}`;
  return cwd === undefined ? piped : `cd ${shellQuote(cwd)} && ${piped}`;
}

function execError(message: string, fields: Partial<ExecError>): ExecError {
  return Object.assign(new Error(message), fields);
}

/**
 * Runs in the box named `boxId`. `run` settles like the local host: it resolves on a zero exit and
 * rejects with an ExecError carrying the exit code and output, and `killed` when the deadline passed.
 * A deadline only stops the wait: Box has no way to end a command that is still running, so a caller
 * that needs it stopped starts it in the background and signals it (lib/box-agent.ts does). A box that
 * no longer exists rejects with HostGoneError.
 */
export function boxHost(boxId: string, api: BoxApi): JobHost {
  const gone = async (error: unknown) => {
    if (error instanceof BoxApiError && error.status === 404 && (await api.get(boxId)) === null) return new HostGoneError(`box ${boxId} is gone`);
    return error;
  };

  async function run(command: string, args: string[], options: ExecOptions = {}) {
    const line = `${command} ${args.join(" ")}`;
    let result;
    try {
      result = await api.exec(boxId, ["sh", "-c", commandScript(command, args, options)], options.timeoutMs);
    } catch (error) {
      if (options.timeoutMs !== undefined && error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw execError(`Command timed out: ${line}`, { killed: true, code: undefined, stdout: "", stderr: "" });
      }
      throw await gone(error);
    }
    if (result.exitCode === 0) return { stdout: result.output, stderr: result.error };
    throw execError(`Command failed: ${line}\n${result.error}`, { code: result.exitCode, stdout: result.output, stderr: result.error, killed: false });
  }

  const succeeds = async (command: string, args: string[]) => {
    try {
      await run(command, args, { timeoutMs: 30_000 });
      return true;
    } catch (error) {
      if ((error as ExecError).code === 1) return false;
      throw error;
    }
  };

  return {
    t3: "t3",
    run,
    async readFile(path) {
      try {
        const text = await api.readFile(boxId, path);
        // Box answers 404 for a missing file and for a missing box alike; the box itself tells them apart.
        if (text === null && (await api.get(boxId)) === null) throw new HostGoneError(`box ${boxId} is gone`);
        return text;
      } catch (error) {
        throw await gone(error);
      }
    },
    async writeFile(path, text) {
      try {
        await api.writeFile(boxId, path, text);
      } catch (error) {
        throw await gone(error);
      }
    },
    exists: (path) => succeeds("test", ["-e", path]),
    list: async (dir) => (await run("ls", ["-1A", dir], { timeoutMs: 30_000 })).stdout.split("\n").filter(Boolean),
    mtimeMs: async (path) => Number((await run("stat", ["-c", "%Y", path], { timeoutMs: 30_000 })).stdout.trim()) * 1000,
    remove: async (path) => void (await run("rm", ["-rf", path], { timeoutMs: 60_000 })),
  };
}
