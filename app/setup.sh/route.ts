import { addresses, setupSh } from "@/lib/setup-script";

/** What the Mac and Linux command of Add machine runs. It holds no secret, so it needs no sign-in. */
export const GET = () => new Response(setupSh(addresses()), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
