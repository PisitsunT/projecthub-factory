"use server";

import { db } from "@/db/client";
import { panelUser } from "@/lib/auth/server";
import { saveNotifications as save, type NotificationInput } from "@/lib/notifications";
import { secretValues } from "@/lib/slack";
import { disconnectSlack as disconnect, fixedAccount, mySlack as mine, sendTest, startConnecting, type SlackAccountDeps } from "@/lib/slack-accounts";
import { panelSlack } from "@/lib/slack-route-deps";

const deps = (): SlackAccountDeps => ({ db, user: panelUser, fixed: fixedAccount() });

export async function saveNotifications(input: NotificationInput) {
  return save({ db, user: panelUser }, input);
}

/** A test message to the viewer's own Slack, or to where everyone's notifications go. */
export async function sendSlackTest(where: "me" | "everyone") {
  return sendTest({ ...deps(), slack: panelSlack(), secrets: secretValues(process.env) }, where);
}

/** The command that connects the Slack account it is typed in to the viewer. */
export async function connectSlack() {
  return startConnecting(deps());
}

/** The viewer's Slack account, asked for while they type the command. */
export async function mySlack() {
  return mine(deps());
}

export async function disconnectSlack() {
  return disconnect(deps());
}
