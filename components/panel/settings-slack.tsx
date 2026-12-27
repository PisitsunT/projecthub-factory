"use client";

import { useEffect, useState } from "react";
import { connectSlack, disconnectSlack, mySlack, sendSlackTest } from "@/app/actions/notifications";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import { CHANNEL_ID, SLACK_CODE_TTL_MS, SLACK_TARGETS, TARGET_LABELS, validTimeZone, type NotificationConfig, type SlackTarget } from "@/lib/notifications";
import { NOTIFY_TOGGLES, type NotifyToggle } from "@/lib/slack";
import type { MySlack, SlackSetup } from "@/lib/slack-accounts";
import { Commands } from "./commands";
import { plural } from "./list-page";
import { Failure } from "./pick";
import { Cmd, Heading, PlainRow, Row, Rows, TONE_ICON, type Tone } from "./settings-parts";

/** How often the page asks whether the command was sent in Slack. */
const POLL_MS = 3_000;

const EVENTS: Record<NotifyToggle, string> = {
  questions: "Questions",
  reviews: "Pull requests to review or take over",
  failures: "Failed runs",
  reverts: "Reverts",
  stops: "Stops that need you",
  merges: "Automatic merges",
};

/** The notification settings side by side, so each can be changed and counted on its own. */
export type SlackValues = Record<NotifyToggle, boolean> & { target: SlackTarget; channelId: string; quiet: boolean; start: string; end: string; zone: string };

export const slackValues = (config: NotificationConfig, browserZone: string): SlackValues => ({
  ...config.events,
  target: config.target,
  channelId: config.channelId ?? "",
  quiet: config.quietHours !== null,
  start: config.quietHours?.start ?? "22:00",
  end: config.quietHours?.end ?? "07:00",
  zone: config.quietHours?.timeZone ?? browserZone,
});

export const slackConfig = ({ target, channelId, quiet, start, end, zone, ...events }: SlackValues): NotificationConfig => ({
  target,
  channelId: channelId.trim() || null,
  events,
  quietHours: quiet ? { start: start.slice(0, 5), end: end.slice(0, 5), timeZone: zone.trim() } : null,
});

export function slackShows(key: keyof SlackValues, values: SlackValues) {
  if (key === "target") return true;
  if (key === "channelId") return values.target === "channel";
  if (key === "start" || key === "end" || key === "zone") return values.target !== "off" && values.quiet;
  return values.target !== "off";
}

/** What keeps the settings from being saved. */
export function slackProblem({ target, channelId, quiet, start, end, zone }: SlackValues) {
  if (target === "channel" && !CHANNEL_ID.test(channelId.trim())) return "Enter the channel's ID to save";
  if (target === "off" || !quiet) return null;
  if (!start || !end) return "Set when quiet hours start and end to save";
  return validTimeZone(zone.trim()) ? null : "Enter a time zone like Europe/Paris to save";
}

type Outcome = { ok: true; message: string } | { ok: false; message: string };

/** Runs one action at a time and says by toast how it went, wherever on the page the viewer is by then. */
function useToasted() {
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<Outcome>) => {
    setBusy(true);
    const outcome = await action().catch((e: unknown): Outcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
    toastManager.add({ type: outcome.ok ? "success" : "error", title: outcome.message });
    setBusy(false);
    return outcome.ok;
  };
  return { busy, run };
}

/** What the page knows of Slack. `people` is how many connected an account, for an admin. */
export type SlackState = { setup: SlackSetup; target: SlackTarget; mine: MySlack; people: number | null };

function connection({ setup, people }: SlackState, target: SlackTarget): { tone: Tone; title: string; hint?: React.ReactNode } {
  const where = "to the panel's environment variables on Vercel, then deploy it again.";
  if (!setup.token) {
    return {
      tone: "missing",
      title: "Slack is not set up",
      hint: (
        <>
          Add <Cmd>SLACK_BOT_TOKEN</Cmd> and <Cmd>SLACK_SIGNING_SECRET</Cmd> {where}
        </>
      ),
    };
  }
  if (!setup.signing) {
    return {
      tone: "warn",
      title: "Slack can be sent to, but nobody can connect or answer from it",
      hint: (
        <>
          Add <Cmd>SLACK_SIGNING_SECRET</Cmd> {where}
        </>
      ),
    };
  }
  if (target === "owner" && !people) return { tone: "warn", title: "Slack is set up, but nobody has connected their account", hint: "Each person connects their own under Your jobs." };
  return { tone: "ok", title: "Slack is set up", hint: people ? `${plural(people, "person has", "people have")} connected their account.` : undefined };
}

const MINE_HINT: Record<SlackTarget, string> = {
  owner: "What needs you is sent to you there, and its buttons do what yours do here.",
  channel: "The factory's messages go to a channel. With your account connected, their buttons work for your jobs.",
  off: "The factory sends no messages now. With your account connected, you can file jobs with /factory.",
};

/** The viewer's own Slack account: connected by typing a one-time command in Slack. */
export function MySlackBlock({ slack: { setup, target, mine }, admin }: { slack: SlackState; admin: boolean }) {
  const [account, setAccount] = useState(mine);
  const [command, setCommand] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const testing = useToasted();
  const leaving = useToasted();

  useEffect(() => {
    if (!command) return;
    const started = Date.now();
    let live = true;
    const timer = setInterval(async () => {
      if (Date.now() - started > SLACK_CODE_TTL_MS) {
        setCommand(null);
        return setFailure("The command wasn't used in time. Get another one.");
      }
      const now = await mySlack().catch(() => null);
      if (!live || !now) return;
      setAccount(now);
      setCommand(null);
      toastManager.add({ type: "success", title: "Your Slack account is connected." });
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [command]);

  const connect = async () => {
    setFailure(null);
    setAsking(true);
    const started = await connectSlack().catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
    setAsking(false);
    if (started.ok) setCommand(started.command);
    else setFailure(started.message);
  };
  const disconnect = async () => {
    if (await leaving.run(disconnectSlack)) setAccount(null);
  };

  const row = () => {
    if (account) {
      return (
        <PlainRow
          title={
            <span className="flex gap-2">
              {TONE_ICON.ok}
              <span>Connected as {account.name ? `@${account.name}` : account.slackId}</span>
            </span>
          }
          hint={account.fixed ? `${MINE_HINT[target]} It is set where the panel is deployed.` : MINE_HINT[target]}
        >
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" loading={testing.busy} disabled={!setup.token} onClick={() => void testing.run(() => sendSlackTest("me"))}>
              Send test message
            </Button>
            {!account.fixed && (
              <Button type="button" variant="ghost" loading={leaving.busy} onClick={() => void disconnect()}>
                Disconnect
              </Button>
            )}
          </div>
        </PlainRow>
      );
    }
    if (!setup.token || !setup.signing) {
      return <PlainRow title="Slack isn't set up for the factory yet" hint={admin ? "See what is missing under Slack notifications." : "Ask an admin to set it up. Then you can connect your account here."} />;
    }
    if (command) {
      return (
        <div className="flex flex-col gap-2 py-3 text-sm">
          <p className="font-medium">Send this in any Slack conversation</p>
          <Commands label="the Slack command">{command}</Commands>
          <div className="flex items-center gap-2">
            <p role="status" className="min-w-0 flex-1 text-pretty text-muted-foreground">
              Waiting for it. It works once, for ten minutes, and connects the account that sends it to you.
            </p>
            <Button type="button" variant="ghost" size="sm" onClick={() => setCommand(null)}>
              Cancel
            </Button>
          </div>
        </div>
      );
    }
    return (
      <PlainRow title="Your account isn't connected" hint={MINE_HINT[target]}>
        <Button type="button" variant="outline" loading={asking} onClick={() => void connect()}>
          Connect Slack
        </Button>
      </PlainRow>
    );
  };

  return (
    <section aria-labelledby="my-slack" className="flex flex-col gap-2">
      <h3 id="my-slack" className="text-sm font-semibold">
        Slack
      </h3>
      <Rows>{row()}</Rows>
      <Failure message={failure} />
    </section>
  );
}

const TARGET_HINTS: Record<SlackTarget, string> = {
  owner: "Whoever has the job hears about it. One nobody has goes to its project's owners.",
  channel: "Everyone in the channel sees every job. Its buttons work only for those who may use them here.",
  off: "Nothing new is sent. Messages already sent are still marked resolved.",
};

export function SlackSection({
  values,
  set,
  unsaved,
  slack,
}: {
  values: SlackValues;
  set: (edit: Partial<SlackValues>) => void;
  unsaved: boolean;
  slack: SlackState;
}) {
  const { busy, run } = useToasted();
  const { target, quiet } = values;
  const { tone, title, hint } = connection(slack, target);
  return (
    <>
      <Heading title="Slack notifications">A message when a job needs someone. It is marked resolved once that is done.</Heading>
      <Rows>
        <PlainRow
          title={
            <span className="flex gap-2">
              {TONE_ICON[tone]}
              {title}
            </span>
          }
          hint={unsaved && tone === "ok" ? "Save first to test it." : hint}
        >
          <Button type="button" variant="outline" loading={busy} disabled={!slack.setup.token || unsaved || target === "off"} onClick={() => void run(() => sendSlackTest("everyone"))}>
            Send test message
          </Button>
        </PlainRow>
        <Row id="slack-target" label="Send to" hint={TARGET_HINTS[target]}>
          <Select items={SLACK_TARGETS.map((t) => ({ value: t, label: TARGET_LABELS[t] }))} value={target} onValueChange={(next) => next && set({ target: next })}>
            <SelectTrigger id="slack-target">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {SLACK_TARGETS.map((t) => (
                <SelectItem key={t} value={t}>
                  {TARGET_LABELS[t]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Row>
        {target === "channel" && (
          <Row id="slack-channel" label="Channel ID" hint="At the bottom of the channel's details in Slack. Invite the app first if the channel is private.">
            <Input id="slack-channel" value={values.channelId} placeholder="C0123456789" spellCheck={false} autoComplete="off" onChange={(e) => set({ channelId: e.target.value })} className="font-mono" />
          </Row>
        )}
      </Rows>
      {target !== "off" && (
        <>
          <section aria-labelledby="slack-events" className="flex flex-col gap-2">
            <h3 id="slack-events" className="text-sm font-semibold">
              Send a message for
            </h3>
            <Rows>
              {NOTIFY_TOGGLES.map((event) => (
                <Row key={event} id={`slack-${event}`} label={EVENTS[event]} toggle>
                  <Switch id={`slack-${event}`} checked={values[event]} onCheckedChange={(on) => set({ [event]: on })} />
                </Row>
              ))}
            </Rows>
          </section>
          <Rows>
            <Row id="slack-quiet" label="Quiet hours" hint="Only failed reverts and stops that couldn't be confirmed are sent. What still needs someone is sent when they end." toggle>
              <Switch id="slack-quiet" checked={quiet} onCheckedChange={(on) => set({ quiet: on })} />
            </Row>
            {quiet && (
              <>
                <PlainRow title="From, until">
                  <div className="flex w-full gap-2 sm:w-72">
                    <Input type="time" aria-label="Quiet hours from" value={values.start} onChange={(e) => set({ start: e.target.value })} />
                    <Input type="time" aria-label="Quiet hours until" value={values.end} onChange={(e) => set({ end: e.target.value })} />
                  </div>
                </PlainRow>
                <Row id="slack-zone" label="Time zone">
                  <Input id="slack-zone" value={values.zone} spellCheck={false} autoComplete="off" onChange={(e) => set({ zone: e.target.value })} />
                </Row>
              </>
            )}
          </Rows>
        </>
      )}
    </>
  );
}
