import { assertScope } from "@/lib/auth/server";
import { sealedResponse, tasksQuery } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(tasksQuery(await assertScope()));
}
