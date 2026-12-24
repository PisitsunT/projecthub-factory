import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import { github } from "@/lib/github/pulls";
import { jobIdForKey, parseJobKey } from "@/lib/live-queries";
import { mergeTarget } from "@/lib/inbox-actions";

/** What the merge dialog shows. A read, so a route and not a server action, which Next runs one at a time. */
export async function GET(_request: Request, { params }: RouteContext<"/api/jobs/[key]/merge-target">) {
  const key = parseJobKey((await params).key);
  if (!key) return Response.json({ error: "invalid job key" }, { status: 400 });
  const id = await jobIdForKey(key);
  if (!id) return Response.json({ target: null }, { status: 404 });
  // Null for someone who may not merge as for a job with nothing to merge, so the route says nothing about either.
  const target = await mergeTarget({ db, pulls: github, user: panelUser }, id);
  return Response.json({ target }, { headers: { "Cache-Control": "no-store" } });
}
