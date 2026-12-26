"use server";

import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import { addAdmin as add, removeAdmin as remove, type MemberDeps } from "@/lib/members";
import { removePerson as removeFromTeam } from "@/lib/team";

const deps: MemberDeps = { db, user: panelUser };

export async function addAdmin(email: string) {
  return add(deps, email);
}

export async function removeAdmin(email: string) {
  return remove(deps, email);
}

export async function removePerson(email: string) {
  return removeFromTeam(deps, email);
}
