import { minting } from "../lib/github/app";
import { MACHINE_HEADER } from "../lib/machine-key";
import { panelUrl } from "../lib/panel-url";
import { decode, encode } from "../lib/runner-api/codec";
import type { InputOf, OpName, OutputOf } from "../lib/runner-api/ops";
import { transport, type Send } from "../lib/runner-api/transport";
import { SourceGoneError } from "../lib/sources/types";
import { forbidInTest } from "../lib/test-mode";
import { config } from "./config";
import { thisMachine } from "./heartbeat";

// The runner's only way to the factory's database: the named operations of the panel's API
// (lib/runner-api/ops.ts), signed in with this machine's key. The runner holds no database password,
// and lint keeps db/client out of this folder.

/** An operation the panel refused, with the reason it gave; `code` is Postgres's for a value someone else holds. */
export class PanelError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Not retried here: every step is idempotent and runs again on the timer. */
const overHttp: Send = async (name, body, machine) => {
  forbidInTest("the panel's runner API");
  if (!config.machineKey) throw new Error("this machine has no key; see Connect the machine in the README");
  const res = await fetch(`${config.panelUrl ?? panelUrl()}/api/runner/${name}`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.machineKey}`, "content-type": "application/json", [MACHINE_HEADER]: machine },
    body,
    // A redirect would mean the address is wrong, and must not carry the key on.
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: await res.text() };
};

type Args<N extends OpName> = undefined extends InputOf<N> ? [input?: InputOf<N>, machine?: string] : [input: InputOf<N>, machine?: string];

/** Asks the panel for one operation. `machine` is who asks, this machine unless a regression plays another. */
export async function api<N extends OpName>(name: N, ...[input, machine]: Args<N>): Promise<OutputOf<N>> {
  const { status, body } = await (transport.send ?? overHttp)(name, input === undefined ? "" : encode(input), machine ?? (await thisMachine()).id);
  if (status === 200) return decode(body) as OutputOf<N>;
  let answer: { error?: string; code?: string } = {};
  try {
    answer = decode(body) as typeof answer;
  } catch {
    // Not the API's own answer, such as a proxy's page; the status says enough.
  }
  const message = answer?.error ?? `the panel answered ${status} to ${name}`;
  if (answer?.code === "gone") throw new SourceGoneError(message);
  throw new PanelError(message, status, answer?.code);
}

// How a machine without the GitHub App's key reaches GitHub (lib/github/app.ts).
minting.panel = (repo) => api("github.token", { repo });
