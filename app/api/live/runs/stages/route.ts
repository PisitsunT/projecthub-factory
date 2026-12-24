import { sealedResponse, seesRun, sessionStagesQuery } from "@/lib/live-queries";
import { sessionParam } from "@/lib/run-links";

export async function POST(request: Request) {
  const sessionId = sessionParam(request);
  if (!sessionId) {
    return Response.json({ error: "invalid session id" }, { status: 400 });
  }
  if (!(await seesRun(sessionId))) return Response.json({ error: "no such run" }, { status: 404 });
  return sealedResponse(sessionStagesQuery(sessionId));
}
