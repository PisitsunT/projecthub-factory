// Whom a task can be given to. Pure, so the forms offer whom the actions allow by the same rule.

/** Someone who can have a task; `projects` is null for an admin, who can in any. */
export type Person = { email: string; projects: readonly string[] | null };

/** Those of them who can have a task of `project`; null is a repository no project has. */
export const inProject = (people: readonly Person[], project: string | null) =>
  people.filter((p) => p.projects === null || (project !== null && p.projects.includes(project))).map((p) => p.email);
