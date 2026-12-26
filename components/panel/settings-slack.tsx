"use client";

import { useState } from "react";
import { sendSlackTest, slackTestStatus } from "@/app/actions/notifications";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import type { SlackReadiness } from "@/lib/machine";
import { CHANNEL_ID, SLACK_TARGETS, TARGET_LABELS, validTimeZone, type NotificationConfig, type SlackTarget } from "@/lib/notifications";
import { NOTIFY_TOGGLES, type NotifyToggle } from "@/lib/slack";
import { Cmd, Heading, PlainRow, Row, Rows, TONE_ICON, type Tone } from "./settings-parts";

const POLL_MS = 1_500;
const GIVE_UP_MS = 60_000;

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

/** Sends a test message and says by toast how it went, wherever on the page the viewer is by then. */
export function useSlackTest() {
  const [testing, setTesting] = useState(false);
  const failed = (title: string) => void toastManager.add({ type: "error", title });
  const test = async () => {
    setTesting(true);
    try {
      const sent = await sendSlackTest(crypto.randomUUID());
      if (!sent.ok) return failed(sent.message);
      const started = Date.now();
      while (Date.now() - started < GIVE_UP_MS) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const outcome = await slackTestStatus(sent.intentId);
        if (outcome.status === "pending") continue;
        if (outcome.status === "done") toastManager.add({ type: "success", title: outcome.message });
        else failed(outcome.message);
        return;
      }
      failed("No runner has sent it yet. Check that one is online on the Machines page.");
    } catch (e) {
      failed(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  };
  return { testing, test };
}

function connection(slack: SlackReadiness | null, target: SlackTarget): { tone: Tone; title: string; hint?: React.ReactNode } {
  const env = <Cmd>~/.config/projecthub-factory/.env.local</Cmd>;
  if (!slack) return { tone: "warn", title: "No machine that is online reports Slack yet", hint: "Runners report it when they start and every few minutes." };
  if (!slack.configured) {
    return {
      tone: "missing",
      title: "Slack is not connected",
      hint: (
        <>
          Add <Cmd>SLACK_BOT_TOKEN</Cmd>, <Cmd>SLACK_SIGNING_SECRET</Cmd> and <Cmd>SLACK_OWNER_USER_ID</Cmd> to {env} on the runner&apos;s machine and restart the runner.
        </>
      ),
    };
  }
  if (!slack.owner && target === "owner") {
    return {
      tone: "warn",
      title: "Slack is connected, but doesn't know who the admin is",
      hint: (
        <>
          Add the admin&apos;s member ID as <Cmd>SLACK_OWNER_USER_ID</Cmd> to {env} on the runner&apos;s machine, or send to a channel.
        </>
      ),
    };
  }
  return { tone: "ok", title: "Slack is connected" };
}

export function SlackSection({
  values,
  set,
  unsaved,
  slack,
  testing,
  onTest,
}: {
  values: SlackValues;
  set: (edit: Partial<SlackValues>) => void;
  unsaved: boolean;
  slack: SlackReadiness | null;
  testing: boolean;
  onTest: () => void;
}) {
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
          hint={hint ?? (unsaved && "Save first to test it.")}
        >
          <Button type="button" variant="outline" loading={testing} disabled={!slack?.configured || unsaved || target === "off"} onClick={onTest}>
            Send test message
          </Button>
        </PlainRow>
        <Row id="slack-target" label="Send to" hint={target === "off" ? "Nothing new is sent. Messages already sent are still marked resolved." : undefined}>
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
