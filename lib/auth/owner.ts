import { ADMIN_ACCESS, allows, allowsIn, type Access, type Capability, type ProjectCapability } from "./roles";

/** `access` is only ever what lib/members.ts read for the session's address, never the session's own. */
export type SessionUser = { email: string; emailVerified: boolean; access?: Access };

/** The admins set where the panel is deployed. The older name still counts, so a deployment from before admins needs no change. */
export const adminAllowlist = () => process.env.FACTORY_ADMIN_EMAILS || process.env.FACTORY_OWNER_EMAILS;

/** Those admins, in the order they are listed. */
export const adminEmails = (allowlist = adminAllowlist()) =>
  (allowlist ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

export function isAllowlisted(email: string | null | undefined, allowlist = adminAllowlist()) {
  return Boolean(email) && adminEmails(allowlist).includes(email!.trim().toLowerCase());
}

// Sign-up can be briefly on to create an account, so an address counts only once its inbox proved it.
export function isConfiguredAdmin(user: SessionUser | null | undefined, allowlist = adminAllowlist()) {
  return user?.emailVerified === true && isAllowlisted(user.email, allowlist);
}

export function accessOf(user: SessionUser | null | undefined): Access | null {
  if (user?.emailVerified !== true) return null;
  if (isConfiguredAdmin(user)) return { ...ADMIN_ACCESS, projects: user.access?.projects ?? [] };
  // Someone in no project has nothing to open.
  return allows(user.access, "view") ? user.access! : null;
}

/** Whether the signed-in person may do it. A configured admin needs no `access`; anyone else without one may do nothing. */
export const can = (user: SessionUser | null | undefined, capability: Capability) => allows(accessOf(user), capability);

/** Whether they may do it in one project; null is a repository no project has. */
export const canIn = (user: SessionUser | null | undefined, capability: ProjectCapability, project: string | null | undefined) =>
  allowsIn(accessOf(user), capability, project);
