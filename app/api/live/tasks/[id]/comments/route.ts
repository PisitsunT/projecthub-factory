import { parseTaskId, sealedResponse, taskCommentsQuery } from "@/lib/live-queries";

export async function POST(_request: Request, { params }: RouteContext<"/api/live/tasks/[id]/comments">) {
  const id = parseTaskId((await params).id);
  if (!id) return Response.json({ error: "invalid task id" }, { status: 400 });
  return sealedResponse(taskCommentsQuery(id));
}
