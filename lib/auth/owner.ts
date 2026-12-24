import { allows, OWNER_ACCESS, type Access, type Capability } from "./roles";

/** `access` is only ever what lib/members.ts read for the session's address, never the session's own. */
export type SessionUser = { email: string; emailVerified: boolean; access?: Access };

/** The factory's owners, in the order they are listed. */
export const ownerEmails = (allowlist = process.env.FACTORY_OWNER_EMAILS) =>
  (allowlist ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

export function isAllowlisted(email: string | null | undefined, allowlist = process.env.FACTORY_OWNER_EMAILS) {
  return Boolean(email) && ownerEmails(allowlist).includes(email!.trim().toLowerCase());
}

// Sign-up can be briefly on to create an account, so an address counts only once its inbox proved it.
export function isOwner(user: SessionUser | null | undefined, allowlist = process.env.FACTORY_OWNER_EMAILS) {
  return user?.emailVerified === true && isAllowlisted(user.email, allowlist);
}

export function accessOf(user: SessionUser | null | undefined): Access | null {
  if (user?.emailVerified !== true) return null;
  return isOwner(user) ? OWNER_ACCESS : (user.access ?? null);
}

/** Whether the signed-in person may do it. An owner needs no `access`; anyone else without one may do nothing. */
export const can = (user: SessionUser | null | undefined, capability: Capability) => allows(accessOf(user), capability);
