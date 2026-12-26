import { addresses, setupPs1 } from "@/lib/setup-script";

/** What the Windows command of Add machine runs. It holds no secret, so it needs no sign-in. */
export const GET = () => new Response(setupPs1(addresses()), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
