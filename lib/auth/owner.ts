export type SessionUser = { email: string; emailVerified: boolean };

/** Everyone who may open the panel, in the order they are listed. */
export const ownerEmails = (allowlist = process.env.FACTORY_OWNER_EMAILS) =>
  (allowlist ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

export function isAllowlisted(email: string | null | undefined, allowlist = process.env.FACTORY_OWNER_EMAILS) {
  return Boolean(email) && ownerEmails(allowlist).includes(email!.trim().toLowerCase());
}

// Sign-up can be briefly on to create the owner, so an allowlisted address counts only once its inbox proved it.
export function isOwner(user: SessionUser | null | undefined, allowlist = process.env.FACTORY_OWNER_EMAILS) {
  return user?.emailVerified === true && isAllowlisted(user.email, allowlist);
}
