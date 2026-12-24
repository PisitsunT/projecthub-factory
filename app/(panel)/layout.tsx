import { cookies } from "next/headers";
import { Suspense } from "react";
import { AccessProvider } from "@/components/panel/access";
import { InboxCount } from "@/components/panel/inbox-count";
import { COLLAPSED_COOKIE, PanelShell } from "@/components/panel/panel-shell";
import { RealtimeRoot } from "@/components/panel/realtime-root";
import { assertAccess, assertScope, assertUser } from "@/lib/auth/server";
import { jobsQuery, load } from "@/lib/live-queries";

async function LiveInboxCount() {
  return <InboxCount jobs={await load(jobsQuery(await assertScope()))} />;
}

export default async function PanelLayout({ children }: LayoutProps<"/">) {
  const collapsed = (await cookies()).get(COLLAPSED_COOKIE)?.value === "false";
  const [access, user] = await Promise.all([assertAccess(), assertUser()]);
  return (
    <AccessProvider access={access} me={user.email}>
      <RealtimeRoot>
        <PanelShell
          defaultCollapsed={collapsed}
          inboxCount={
            <Suspense fallback={null}>
              <LiveInboxCount />
            </Suspense>
          }
        >
          {children}
        </PanelShell>
      </RealtimeRoot>
    </AccessProvider>
  );
}
