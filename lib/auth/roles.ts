// Who may do what in the panel. Owners are the addresses in FACTORY_OWNER_EMAILS, so no change made
// in the panel can lock them out or make one; the rest of the team is the `members` table, edited on
// the Team page. Pure, so the pages hide what the actions refuse by the same rule.

export const MEMBER_ROLES = ["member", "viewer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export type Role = "owner" | MemberRole;

export type Access = { role: Role; canMerge: boolean };

/**
 * `view`: open the panel. `work`: file, start and stop tasks, answer the inbox, add a repository, and
 * set up their own machines, repositories and defaults. `merge`: approve a pull request. `admin`: the
 * factory's settings, the rules of a repository, shared machines, notifications, the team and a sandbox's T3. Whose
 * tasks and jobs any of it reaches is lib/scope.ts.
 */
export type Capability = "view" | "work" | "merge" | "admin";

export const OWNER_ACCESS: Access = { role: "owner", canMerge: true };

export const ROLE_LABELS: Record<Role, string> = { owner: "Owner", member: "Member", viewer: "Viewer" };
export const ROLE_HINTS: Record<MemberRole, string> = {
  member: "Files tasks, runs the ones they filed, were given or came from GitHub issues, and sees no others.",
  viewer: "Sees the tasks from GitHub issues and the ones they filed or had as a member, and changes nothing.",
};

export function allows(access: Access | null | undefined, capability: Capability): boolean {
  if (!access) return false;
  switch (capability) {
    case "view":
      return true;
    case "work":
      return access.role !== "viewer";
    case "merge":
      return access.role === "owner" || (access.role === "member" && access.canMerge);
    case "admin":
      return access.role === "owner";
    default: {
      const never: never = capability;
      throw new Error(`unknown capability ${String(never)}`);
    }
  }
}

/** What a refused action says. */
export const REFUSED = {
  work: "You can only view this factory. Ask an owner to make you a member.",
  merge: "You can't merge pull requests here. Ask an owner to allow it.",
} as const satisfies Partial<Record<Capability, string>>;
