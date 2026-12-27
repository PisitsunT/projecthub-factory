import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as schema from "@/db/schema";
import { notificationSettings, type NotificationSettingsRow } from "@/db/schema";
import { can, type SessionUser } from "@/lib/auth/owner";

// Where Slack notifications go and which events send one (lib/slack.ts). The panel's Settings
// edits the one row; the notifier (lib/slack-notifier.ts) reads it every pass. Without a row, each
// person who connected Slack gets a direct message about every event that waits on them.
//
// Quiet hours hold back everything but the urgent kinds. Nothing is queued: an event still waiting
// on someone when quiet hours end is posted then, and one that resolved meanwhile never is.

export const NOTIFICATIONS_ID = "factory";

/** `owner` is whoever the event waits on, each in their own direct messages. */
export const SLACK_TARGETS = ["owner", "channel", "off"] as const;
export type SlackTarget = (typeof SLACK_TARGETS)[number];
export const TARGET_LABELS: Record<SlackTarget, string> = { owner: "Direct message to each person", channel: "A channel", off: "Off" };

/** Some browsers' time inputs send seconds too; they are dropped. */
const timeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Use a time like 22:00.")
  .transform((time) => time.slice(0, 5));

export const validTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export const quietHoursSchema = z.object({
  start: timeSchema,
  end: timeSchema,
  timeZone: z.string().trim().refine(validTimeZone, "Unknown time zone."),
});
export type QuietHours = z.infer<typeof quietHoursSchema>;

/** A Slack channel id: public channels start with C, private ones with G or C. */
export const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/;

const eventsSchema = z
  .object({
    questions: z.boolean().default(true),
    reviews: z.boolean().default(true),
    failures: z.boolean().default(true),
    reverts: z.boolean().default(true),
    stops: z.boolean().default(true),
    merges: z.boolean().default(true),
  })
  .prefault({});

export const notificationConfigSchema = z
  .object({
    target: z.enum(SLACK_TARGETS).default("owner"),
    channelId: z.string().trim().nullable().default(null),
    events: eventsSchema,
    quietHours: quietHoursSchema.nullable().default(null),
  })
  .superRefine((config, ctx) => {
    if (config.target === "channel" && !CHANNEL_ID.test(config.channelId ?? "")) {
      ctx.addIssue({ code: "custom", path: ["channelId"], message: "Enter the channel's id, like C0123456789, from its details in Slack." });
    }
  });
export type NotificationConfig = z.output<typeof notificationConfigSchema>;
export type NotificationInput = z.input<typeof notificationConfigSchema>;

export const DEFAULT_NOTIFICATIONS: NotificationConfig = notificationConfigSchema.parse({});

/** A row that no longer parses falls back to the defaults rather than silencing Slack. */
export const parseNotificationConfig = (value: unknown): NotificationConfig => notificationConfigSchema.safeParse(value ?? {}).data ?? DEFAULT_NOTIFICATIONS;

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** Whether `now` falls in the quiet hours, read on the zone's clock; start equal to end means never. */
export function inQuietHours(quiet: QuietHours | null, now: Date) {
  if (!quiet) return false;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: quiet.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const local = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  return start < end ? local >= start && local < end : local >= start || local < end;
}

type Db = NodePgDatabase<typeof schema>;

export async function readNotifications(database: Pick<Db, "select">): Promise<NotificationSettingsRow | null> {
  const [row] = await database.select().from(notificationSettings).where(eq(notificationSettings.id, NOTIFICATIONS_ID));
  return row ?? null;
}

export type NotificationDeps = {
  db: Db;
  user: () => Promise<SessionUser | null | undefined>;
  now?: () => Date;
};

export type NotificationOutcome = { ok: true; message?: string } | { ok: false; message: string };

const ADMIN_ONLY = "Only an admin can change notifications.";

export async function saveNotifications(deps: NotificationDeps, input: unknown): Promise<NotificationOutcome> {
  const user = await deps.user();
  if (!user || !can(user, "admin")) return { ok: false, message: ADMIN_ONLY };
  const parsed = notificationConfigSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "The notification settings are not valid." };
  const config = parsed.data;
  const at = (deps.now ?? (() => new Date()))();
  const values = { config, updated_at: at, updated_by: user.email };
  await deps.db
    .insert(notificationSettings)
    .values({ id: NOTIFICATIONS_ID, ...values })
    .onConflictDoUpdate({ target: notificationSettings.id, set: values });
  return { ok: true };
}

/** How long a code that connects a Slack account (lib/slack-accounts.ts) waits to be typed. */
export const SLACK_CODE_TTL_MS = 10 * 60_000;
