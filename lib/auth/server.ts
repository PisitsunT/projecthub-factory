import { createNeonAuth } from "@neondatabase/auth/next/server";
import { cache } from "react";
import { db } from "@/db/client";
import { withAccess } from "@/lib/members";
import { machineScopeOf, scopeOf } from "@/lib/scope";
import { accessOf, isOwner } from "./owner";

export const auth = createNeonAuth({
  baseUrl: process.env.NEON_AUTH_BASE_URL!,
  cookies: { secret: process.env.NEON_AUTH_COOKIE_SECRET! },
});

/** Who is signed in, with what the team list lets them do. A session alone says only who they are. */
export const panelUser = async () => withAccess(db, (await auth.getSession()).data?.user);

const NO_SESSION = "a panel session is required";

/** The signed-in person, for rendering the panel; throws for anyone not on the team. */
export const assertUser = cache(async () => {
  const user = await panelUser();
  if (!user || !accessOf(user)) throw new Error(NO_SESSION);
  return user;
});

/** What the signed-in person may do, for reading the panel; throws for anyone not on the team. */
export const assertAccess = async () => accessOf(await assertUser())!;

/** Whose work the signed-in person sees; throws for anyone not on the team. */
export const assertScope = async () => scopeOf(await assertUser())!;

/** Whose machines they see. */
export const assertMachineScope = async () => machineScopeOf(await assertUser())!;

export const assertOwner = cache(async () => {
  const { data } = await auth.getSession();
  if (!isOwner(data?.user)) throw new Error("an owner session is required");
});
