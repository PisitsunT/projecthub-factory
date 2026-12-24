import { jobEvidenceQuery, jobIdForKey, parseJobKey, sealedResponse } from "@/lib/live-queries";

export async function POST(
  _request: Request,
  { params }: RouteContext<"/api/live/jobs/[key]/evidence">,
) {
  const key = parseJobKey((await params).key);
  if (!key) {
    return Response.json({ error: "invalid job key" }, { status: 400 });
  }
  if (!(await jobIdForKey(key))) return Response.json({ error: "no such job" }, { status: 404 });
  return sealedResponse(jobEvidenceQuery(key));
}
