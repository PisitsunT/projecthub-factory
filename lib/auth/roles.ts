// Who may do what in the panel. An admin runs the factory and may do everything everywhere: the
// addresses in FACTORY_ADMIN_EMAILS, which no change made in the panel can lock out, and those added
// on the Team page. Everyone else has a role per project (lib/projects.ts), so one person can own one
// project and only view another. Pure, so the pages hide what the actions refuse by the same rule.

export const PROJECT_ROLES = ["owner", "member", "viewer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

/** What someone may do in one project. */
export type ProjectAccess = { id: string; name: string; role: ProjectRole; canMerge: boolean };

/** An admin's `projects` say only what they answer for; `admin` already allows everything. */
export type Access = { admin: boolean; projects: readonly ProjectAccess[] };

/**
 * What needs no particular project. `view`: open the panel. `work`: work in at least one project, so
 * have machines and defaults of their own. `lead`: own at least one project, so open the Projects
 * page and add repositories. `admin`: the factory's settings, projects, admins, notifications, the
 * default repository, machines for everyone and a sandbox's T3.
 */
export type Capability = "view" | "work" | "lead" | "admin";

/**
 * What is asked of one project. `work`: file, start and stop its tasks and answer its inbox. `merge`:
 * approve its pull requests. `manage`: see all its work, set its repositories' rules and secrets, its
 * members and viewers, and share a machine with it. Whose tasks any of it reaches is lib/scope.ts.
 */
export type ProjectCapability = "work" | "merge" | "manage";

export const ADMIN_ACCESS: Access = { admin: true, projects: [] };

export const ROLE_LABELS: Record<ProjectRole, string> = { owner: "Owner", member: "Member", viewer: "Viewer" };
export const ROLE_HINTS: Record<ProjectRole, string> = {
  owner: "Sees and merges everything in the project, sets its repositories' rules and secrets, adds members and viewers, and shares machines with it.",
  member: "Files tasks, runs the ones they filed, were given or came from GitHub issues, and sees no others.",
  viewer: "Sees the tasks from GitHub issues and the ones they filed or had as a member, and changes nothing.",
};

/** Whether it is allowed in `project`. Null is a repository no project has, which is the admins' alone. */
export function allowsIn(access: Access | null | undefined, capability: ProjectCapability, project: string | null | undefined): boolean {
  if (!access) return false;
  if (access.admin) return true;
  const mine = project ? access.projects.find((p) => p.id === project) : undefined;
  if (!mine) return false;
  switch (capability) {
    case "work":
      return mine.role !== "viewer";
    case "merge":
      return mine.role === "owner" || (mine.role === "member" && mine.canMerge);
    case "manage":
      return mine.role === "owner";
    default: {
      const never: never = capability;
      throw new Error(`unknown project capability ${String(never)}`);
    }
  }
}

export function allows(access: Access | null | undefined, capability: Capability): boolean {
  if (!access) return false;
  if (access.admin) return true;
  switch (capability) {
    case "view":
      return access.projects.length > 0;
    case "work":
      return access.projects.some((p) => p.role !== "viewer");
    case "lead":
      return access.projects.some((p) => p.role === "owner");
    case "admin":
      return false;
    default: {
      const never: never = capability;
      throw new Error(`unknown capability ${String(never)}`);
    }
  }
}

/** Whether someone may put a person in `role` in `project`, or change or remove one who has it. Only an admin decides who owns a project. */
export const mayManage = (access: Access | null | undefined, project: string, role: ProjectRole) =>
  Boolean(access?.admin) || (role !== "owner" && allowsIn(access, "manage", project));

/** What a refused action says. */
export const REFUSED = {
  work: "You can only view this. Ask an owner of the project to make you a member.",
  merge: "You can't merge pull requests here. Ask an owner of the project to allow it.",
  manage: "Only an admin or an owner of its project can change a repository.",
} as const satisfies Record<ProjectCapability, string>;
