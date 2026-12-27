import { after } from "next/server";
import { db } from "@/db/client";
import { handleRunner } from "@/lib/runner-api/handler";
import { notifyFromPanel } from "@/lib/slack-route-deps";

export const runtime = "nodejs";
export const maxDuration = 60;

/** What a runner reads and writes, one operation per request. The proxy lets it through; the machine's key is the check. */
export async function POST(request: Request, { params }: RouteContext<"/api/runner/[op]">) {
  const { op } = await params;
  const response = await handleRunner(db, request, op);
  // The panel has no clock of its own, so each machine's heartbeat is what sends Slack what is new.
  if (op === "machine.heartbeat" && response.ok) after(notifyFromPanel);
  return response;
}
