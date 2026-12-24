import { assertScope } from "@/lib/auth/server";
import { agentsOverviewQuery, sealedResponse } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(agentsOverviewQuery(await assertScope()));
}
