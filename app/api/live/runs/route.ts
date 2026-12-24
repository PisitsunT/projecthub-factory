import { assertScope } from "@/lib/auth/server";
import { runsQuery, sealedResponse } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(runsQuery(await assertScope()));
}
