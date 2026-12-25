// Whom a task can be given to. Pure, so the forms offer whom the actions allow by the same rule.

/** Someone who can have a task; `projects` is null for an admin, who can in any. */
export type Person = { email: string; projects: readonly string[] | null };

/** Those of them who can have a task of `project`; null is a repository no project has. */
export const inProject = (people: readonly Person[], project: string | null) =>
  people.filter((p) => p.projects === null || (project !== null && p.projects.includes(project))).map((p) => p.email);

/** What an assignee field offers: `items` name people by email, null being whatever leaving it out means, and `hint` says why there is no choice. */
export type AssigneeChoices = { items: { email: string | null; label: string }[]; hint?: string };

/**
 * The assignee field of a task in `project`. `unassigned` is what leaving it out means: for a new job
 * that is the viewer, who then isn't offered twice. `people` is null for someone who may not change it.
 */
export function assigneeChoices(people: readonly Person[] | null, project: string | null, me: string, assignee: string | null, unassigned: "me" | "nobody"): AssigneeChoices {
  const name = (email: string) => (email === me ? "Me" : email);
  const items: AssigneeChoices["items"] = [{ email: null, label: unassigned === "me" ? "Me" : "Nobody" }];
  if (!people) {
    if (assignee) items.push({ email: assignee, label: name(assignee) });
    return { items, hint: "Only whoever filed the task, an owner of its project or an admin can change this." };
  }
  const theirs = inProject(people, project);
  const others = theirs.filter((email) => email !== me);
  if (unassigned === "nobody" && theirs.includes(me)) items.push({ email: me, label: "Me" });
  items.push(...others.map((email) => ({ email, label: email })));
  // Someone picked before the repository changed, or who left the project; hiding them would save them unseen.
  if (assignee && !items.some((i) => i.email === assignee)) items.push({ email: assignee, label: `${name(assignee)} (not in this project)` });
  if (others.length > 0) return { items };
  return {
    items,
    hint: project === null ? "Only admins can have it: its repository is in no project." : "Nobody else can have it yet. An admin or the project's owner adds people on the Projects page.",
  };
}
