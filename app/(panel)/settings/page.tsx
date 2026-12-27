import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { Settings } from "@/components/panel/settings";
import { FormSkeleton, PageSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { can } from "@/lib/auth/owner";
import { assertMachineScope, assertUser } from "@/lib/auth/server";
import { load, machinesQuery } from "@/lib/live-queries";
import { parseNotificationConfig, readNotifications } from "@/lib/notifications";
import { readPrefs } from "@/lib/person-settings";
import { readSettings } from "@/lib/settings";
import { fixedAccount, mySlack, slackPeople, slackSetup } from "@/lib/slack-accounts";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const user = await assertUser();
  if (!can(user, "work")) notFound();
  const admin = can(user, "admin");
  const scope = await assertMachineScope();
  const fixed = fixedAccount();
  const [machines, saved, prefs, notifications, account, people, { section }] = await Promise.all([
    load(machinesQuery(scope)),
    readSettings(db),
    readPrefs(db, user.email),
    readNotifications(db),
    mySlack({ db, user: async () => user, fixed }),
    admin ? slackPeople(db, fixed) : null,
    searchParams,
  ]);
  return (
    <Settings
      machines={machines}
      saved={saved}
      mine={prefs.settings}
      notifications={admin ? notifications : null}
      slack={{ setup: slackSetup(), target: parseNotificationConfig(notifications?.config).target, mine: account, people: people && people.length }}
      section={typeof section === "string" ? section : undefined}
    />
  );
}

export default function SettingsPage(props: PageProps<"/settings">) {
  return (
    <Suspense fallback={<PageSkeleton title="Settings"><FormSkeleton sections={1} /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
