import { after } from "next/server";
import { db } from "@/db/client";
import { inboxDeps } from "@/lib/inbox-deps";
import { panelUrl, redact, secretValues } from "@/lib/slack";
import { finishConnecting, fixedAccount, personOfSlack } from "@/lib/slack-accounts";
import { postResponse, slackClient, type SlackClientOptions } from "@/lib/slack-api";
import type { InteractionDeps } from "@/lib/slack-interactions";
import { notifySlack } from "@/lib/slack-notifier";
import { safeMessage } from "@/lib/slack-request";

/** The Slack app the panel is deployed with; null without SLACK_BOT_TOKEN. */
export function panelSlack(options: Pick<SlackClientOptions, "minGapMs" | "maxWaitMs" | "retries"> = { minGapMs: 0 }) {
  const token = process.env.SLACK_BOT_TOKEN?.trim();
  return token ? slackClient({ token, baseUrl: process.env.SLACK_API_URL?.trim() || undefined, ...options }) : null;
}

/** What Slack's routes act with: the app's env, the panel's actions as whoever's account it is, and next/server's after. */
export function slackRouteDeps(): InteractionDeps {
  const fixed = fixedAccount();
  return {
    signingSecret: process.env.SLACK_SIGNING_SECRET?.trim(),
    db,
    personOf: (slackId) => personOfSlack(db, slackId, fixed),
    inboxAs: inboxDeps,
    connect: (slackId, name, code) => finishConnecting({ db }, slackId, name, code),
    slack: panelSlack(),
    respond: postResponse,
    panelUrl: panelUrl(),
    secrets: secretValues(process.env),
    after,
  };
}

/** One pass of the notifier, where the panel has a Slack app. Never throws: nobody waits for it. */
export async function notifyFromPanel() {
  // A longer pause than this ends the pass, since the route's time is short; the next one waits it out.
  const slack = panelSlack({ maxWaitMs: 5_000, retries: 1 });
  if (!slack) return;
  const secrets = secretValues(process.env);
  try {
    const result = await notifySlack({ db, slack, fixed: fixedAccount(), panelUrl: panelUrl(), secrets });
    if (result !== "not now" && result.errors) console.error(`slack: ${redact(result.errors.join("; "), secrets)}`);
  } catch (error) {
    console.error(`slack: ${safeMessage(secrets, error)}`);
  }
}
