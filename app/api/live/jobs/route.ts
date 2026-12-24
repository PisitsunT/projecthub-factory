import { assertScope } from "@/lib/auth/server";
import { jobsQuery, sealedResponse } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(jobsQuery(await assertScope()));
}
