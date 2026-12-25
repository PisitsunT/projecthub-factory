import { db } from "@/db/client";
import { handleRunner } from "@/lib/runner-api/handler";

export const runtime = "nodejs";
export const maxDuration = 60;

/** What a runner reads and writes, one operation per request. The proxy lets it through; the machine's key is the check. */
export async function POST(request: Request, { params }: RouteContext<"/api/runner/[op]">) {
  return handleRunner(db, request, (await params).op);
}
