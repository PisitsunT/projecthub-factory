import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { TaskDetail } from "@/components/panel/task-detail";
import { db } from "@/db/client";
import { jobsQuery, load, machinesQuery, taskCommentsQuery, taskIdForKey, taskQuery } from "@/lib/live-queries";
import { assertMachineScope, assertScope, assertUser } from "@/lib/auth/server";
import { peopleFor } from "@/lib/members";
import { panelRepos } from "@/lib/new-job-deps";

async function Task({ params }: { params: Promise<{ key: string }> }) {
  // Checks the session before anything is read.
  const id = await taskIdForKey((await params).key);
  if (!id) notFound();
  const user = await assertUser();
  const scope = await assertScope();
  const [task, comments, jobs, machines, registry, people] = await Promise.all([
    load(taskQuery(id)),
    load(taskCommentsQuery(id)),
    load(jobsQuery(scope)),
    load(machinesQuery(await assertMachineScope())),
    panelRepos(user),
    peopleFor(db, user),
  ]);
  return (
    <TaskDetail
      key={id}
      id={id}
      task={task}
      comments={comments}
      jobs={jobs}
      machines={machines}
      registry={registry}
      people={people}
    />
  );
}

export default function TaskPage(props: PageProps<"/tasks/[key]">) {
  return (
    <Suspense fallback={<PageSkeleton title="Task"><RowsSkeleton /></PageSkeleton>}>
      <Task params={props.params} />
    </Suspense>
  );
}
