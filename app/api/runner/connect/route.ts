import { db } from "@/db/client";
import { askToConnect } from "@/lib/machine-requests";

export const runtime = "nodejs";

const MOST_BYTES = 4096;

/** A machine without a key asks to be connected. Open to anyone; nothing comes of it until someone signed in lets the machine in. */
export async function POST(request: Request) {
  const body = await request.text();
  let sent: unknown;
  try {
    sent = body.length > MOST_BYTES ? undefined : JSON.parse(body);
  } catch {
    // Refused below, like any other body that is not a request.
  }
  const asked = await askToConnect(db, sent);
  return Response.json(asked.ok ? { code: asked.code } : { error: asked.message }, { status: asked.ok ? 200 : asked.status, headers: { "Cache-Control": "no-store" } });
}
