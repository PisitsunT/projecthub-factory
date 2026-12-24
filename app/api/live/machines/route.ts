import { assertMachineScope } from "@/lib/auth/server";
import { machinesQuery, sealedResponse } from "@/lib/live-queries";

export async function POST() {
  return sealedResponse(machinesQuery(await assertMachineScope()));
}
