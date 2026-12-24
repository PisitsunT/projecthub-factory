import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { SettingsForm } from "@/components/panel/settings-form";
import { FormSkeleton, PageSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { readNotifications } from "@/lib/notifications";
import { readPrefs } from "@/lib/person-settings";
import { readSettings } from "@/lib/settings";

async function Panel() {
  // Without a search param to make the page dynamic, Next would try to prerender it and log the cookie read as an error.
  await connection();
  const user = await assertUser();
  if (!can(user, "work")) notFound();
  const scope = await assertMachineScope();
  const [machines, saved, prefs, notifications] = await Promise.all([
    load(machinesQuery(scope)),
    readSettings(db),
    readPrefs(db, user.email),
    can(user, "admin") ? readNotifications(db) : null,
  ]);
  return <SettingsForm machines={machines} saved={saved} mine={prefs.settings} notifications={notifications} />;
}

export default function SettingsPage() {
  return (
    <Suspense fallback={<PageSkeleton title="Settings"><FormSkeleton /></PageSkeleton>}>
      <Panel />
    </Suspense>
  );
}
