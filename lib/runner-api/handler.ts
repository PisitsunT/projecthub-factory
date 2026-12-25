import { bearer, MACHINE_HEADER } from "../machine-key";
import { machineOfKey } from "../machine-keys";
import { encode } from "./codec";
import { serve, type Answer } from "./ops";
import type { Db } from "./scope";

/** Streamed, since Vercel cuts a buffered response at 4.5 MB and a task's image can be more than that in base64. */
const respond = ({ status, body }: Answer) =>
  new Response(new Blob([body]).stream(), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** One runner request: its key says which machine asks, and the machine it names must be that one. */
export async function handleRunner(db: Db, request: Request, name: string): Promise<Response> {
  const me = await machineOfKey(db, bearer(request.headers));
  if (!me) return respond({ status: 401, body: encode({ error: "This machine's key is not valid. It was revoked, or replaced by a newer one." }) });
  const named = request.headers.get(MACHINE_HEADER);
  if (named !== me) return respond({ status: 403, body: encode({ error: "This key is another machine's. Give this machine its own on the Machines page." }) });
  return respond(await serve(db, me, name, await request.text()));
}
