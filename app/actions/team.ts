"use server";

import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import { removeMember as remove, saveMember as save, type MemberDeps, type MemberInput } from "@/lib/members";

const deps: MemberDeps = { db, user: panelUser };

export async function saveMember(input: MemberInput) {
  return save(deps, input);
}

export async function removeMember(email: string) {
  return remove(deps, email);
}
