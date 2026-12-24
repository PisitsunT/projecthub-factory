import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { TaskDetail } from "@/components/panel/task-detail";
import { db } from "@/db/client";
import { ownerEmails } from "@/lib/auth/owner";
import { jobsQuery, load, machinesQuery, taskCommentsQuery, taskIdForKey, taskQuery } from "@/lib/live-queries";
import { readRegistry } from "@/lib/repositories";

async function Task({ params }: { params: Promise<{ key: string }> }) {
  // Checks the owner before anything is read.
  const id = await taskIdForKey((await params).key);
  if (!id) notFound();
  const [task, comments, jobs, machines, registry] = await Promise.all([
    load(taskQuery(id)),
    load(taskCommentsQuery(id)),
    load(jobsQuery()),
    load(machinesQuery()),
    readRegistry(db),
  ]);
  return (
    <TaskDetail
      key={id}
      id={id}
      task={task}
      comments={comments}
      jobs={jobs}
      machines={machines}
      registry={registry.map((r) => ({ repo: r.repo, display_name: r.display_name, enabled: r.enabled, is_default: r.is_default }))}
      owners={ownerEmails()}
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
