import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Settings } from "@/components/panel/settings";
import { FormSkeleton, PageSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { readNotifications } from "@/lib/notifications";
import { readPrefs } from "@/lib/person-settings";
import { readSettings } from "@/lib/settings";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  if (!can(user, "work")) notFound();
  const scope = await assertMachineScope();
  const [machines, saved, prefs, notifications, { section }] = await Promise.all([
    load(machinesQuery(scope)),
    readSettings(db),
    readPrefs(db, user.email),
    can(user, "admin") ? readNotifications(db) : null,
    searchParams,
  ]);
  return <Settings machines={machines} saved={saved} mine={prefs.settings} notifications={notifications} section={typeof section === "string" ? section : undefined} />;
}

export default function SettingsPage(props: PageProps<"/settings">) {
  return (
    <Suspense fallback={<PageSkeleton title="Settings"><FormSkeleton sections={1} /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
