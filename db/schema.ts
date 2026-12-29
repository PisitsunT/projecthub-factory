import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { AgentTeam } from "../lib/agent-team";
import { STAGES } from "../lib/events";
import type { AssessmentInput } from "../lib/assessment";
import type { ProjectRole } from "../lib/auth/roles";
import type { CheckSource, EvidenceCheck, EvidenceSummary, Producer } from "../lib/evidence";
import { DEFAULT_EXECUTION, type Execution } from "../lib/execution";
import type { CiIntake } from "../lib/ci-intake";
import type { Autonomy, MergeDecision } from "../lib/merge-decision";
import type { FixRound } from "../lib/pr-fixes";
import type { QuietMinutes } from "../lib/repo-definition";
import type { TestPrune } from "../lib/test-prune";
import type { NotificationConfig } from "../lib/notifications";
import type { ScreenshotType } from "../lib/screenshots";
import { ONBOARDING_STATES, type OnboardingDetail } from "../lib/onboarding";
import type { NotifyKind, SlackMessageState } from "../lib/slack";
import type { JobId, JobSource } from "../lib/sources/shapes";
import type { StopRecord } from "../lib/stop";
import type { TaskKind } from "../lib/task-kinds";
import { RESERVED_PREFIXES, TASK_PREFIX, TASK_STATUSES, type IssueEdit, type IssueText, type TaskStatus } from "../lib/tasks";
import type { SourceOverrides, TicketRecord } from "../lib/ticket-overrides";

// Keys equal column names: the Neon Realtime Drizzle adapter requires it.
// Token counters are float8 because int8 and numeric reach live subscribers as strings.

export const runStatus = pgEnum("run_status", ["active", "idle", "ended"]);
export const runStage = pgEnum("run_stage", STAGES);
export const agentStatus = pgEnum("agent_status", [
  "running",
  "completed",
  "failed",
]);

const ts = (name: string) => timestamp(name, { withTimezone: true });

const tokens = () => ({
  input_tokens: doublePrecision("input_tokens").notNull().default(0),
  output_tokens: doublePrecision("output_tokens").notNull().default(0),
  cache_read_tokens: doublePrecision("cache_read_tokens").notNull().default(0),
  cache_write_tokens: doublePrecision("cache_write_tokens")
    .notNull()
    .default(0),
});

export const events = pgTable(
  "events",
  {
    event_id: text("event_id").primaryKey(),
    session_id: text("session_id").notNull(),
    kind: text("kind").notNull(),
    at: ts("at").notNull(),
    // Set on stage events, so a job's stage history spans every session that worked on it.
    job_key: text("job_key"),
    payload: jsonb("payload").notNull(),
    /** Why ingest refused this stage event; null when the job and the run took it. */
    refusal: text("refusal"),
  },
  (t) => [
    index("events_session_at_idx").on(t.session_id, t.at),
    index("events_job_key_idx").on(t.job_key),
  ],
);

export const runs = pgTable(
  "runs",
  {
    session_id: text("session_id").primaryKey(),
    cwd: text("cwd"),
    repo: text("repo"),
    branch: text("branch"),
    job_key: text("job_key"),
    t3_thread_id: text("t3_thread_id"),
    title: text("title"),
    status: runStatus("status").notNull().default("active"),
    stage: runStage("stage"),
    // Stage moves on its own clock: a stage report can land after a later turn_stop.
    stage_at: ts("stage_at"),
    stage_summary: text("stage_summary"),
    question: text("question"),
    pr_url: text("pr_url"),
    transcript_path: text("transcript_path"),
    started_at: ts("started_at").notNull(),
    last_event_at: ts("last_event_at").notNull(),
    model: text("model"),
    /** Whose job it works on, who filed it and its project; triggers (migrations 0045 to 0047) copy them from the job. Null for a run of no job. */
    person: text("person"),
    created_by: text("created_by"),
    project: text("project"),
    ...tokens(),
  },
  (t) => [index("runs_last_event_at_idx").on(t.last_event_at), index("runs_job_key_idx").on(t.job_key)],
);

export const agents = pgTable(
  "agents",
  {
    tool_use_id: text("tool_use_id").primaryKey(),
    session_id: text("session_id").notNull(),
    agent_id: text("agent_id").unique(),
    parent_agent_id: text("parent_agent_id"),
    subagent_type: text("subagent_type"),
    description: text("description"),
    model: text("model"),
    status: agentStatus("status").notNull().default("running"),
    started_at: ts("started_at").notNull(),
    ended_at: ts("ended_at"),
    /** Its run's, kept by the same triggers. */
    person: text("person"),
    created_by: text("created_by"),
    project: text("project"),
    ...tokens(),
  },
  (t) => [index("agents_session_idx").on(t.session_id)],
);

export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey().$type<JobId>(),
    /** A key of SOURCES (lib/sources); text, so a new source needs no enum migration. */
    source: text("source").$type<JobSource>().notNull().default("linear"),
    external_id: text("external_id").notNull(),
    key: text("key").notNull().unique(),
    title: text("title").notNull(),
    url: text("url").notNull(),
    description: text("description"),
    repo: text("repo").notNull(),
    writeback: jsonb("writeback").notNull(),
    source_state: jsonb("source_state").notNull(),
    stage: runStage("stage").notNull().default("queued"),
    stage_at: ts("stage_at"),
    stage_summary: text("stage_summary"),
    question: text("question"),
    pr_url: text("pr_url"),
    /** The stage event the job's stage came from; write-back keys its source comment on it. */
    stage_event_id: text("stage_event_id"),
    synced_event_id: text("synced_event_id"),
    /** Reply ids already handed to a thread; the replay guard for resumes. */
    delivered_reply_ids: jsonb("delivered_reply_ids").$type<string[]>().notNull().default([]),
    answered_at: ts("answered_at"),
    answer: text("answer"),
    /** The question and answer a relaunched thread gets when the original thread is gone. */
    resume_context: text("resume_context"),
    /** Each retry after a failure is a new attempt on its own branch. */
    attempt: integer("attempt").notNull().default(1),
    /** Why the previous attempt failed; the next attempt's first message quotes it. */
    previous_failure: text("previous_failure"),
    /** The owner's note for one attempt, from Retry in the inbox. Keyed by attempt, so a later attempt ignores a stale note and the claim need not clear it. */
    attempt_note: jsonb("attempt_note").$type<{ attempt: number; text: string }>(),
    /** Unused: the per-attempt cap it held was removed. Kept, with a default, for runners and ingest deployed before that. */
    budget_usd: doublePrecision("budget_usd").notNull().default(5),
    /** When the watchdog nudged a stuck run, and in which stage; cleared once the stage moves on. */
    nudged_at: ts("nudged_at"),
    nudged_stage: runStage("nudged_stage"),
    /** The thread a stop message reached; a stop recorded before the thread was known waits for it. */
    stop_sent_to: text("stop_sent_to"),
    /** The stop recorded for this attempt. A later stage, such as a merge, leaves it, so an owed stop is still sent. */
    stop_event_id: text("stop_event_id"),
    /** Where the attempt's stop is on its way to a verified end; see lib/stop.ts. Null for a job never stopped. */
    stop: jsonb("stop").$type<StopRecord>(),
    /** The branch this attempt's thread was cut from and told to target; null before a launch and for launches recorded before it was kept. */
    base_branch: text("base_branch"),
    /** The PR head the factory last sent back to its thread because it conflicted with its base branch. */
    conflict_head: text("conflict_head"),
    /** The times this attempt's PR went back to its thread to get green, oldest first; see lib/pr-fixes.ts. */
    fix_rounds: jsonb("fix_rounds").$type<FixRound[]>().notNull().default([]),
    t3_thread_id: text("t3_thread_id"),
    machine_id: text("machine_id"),
    /** The only machine that may launch the job; null lets any. machine_id says which one holds it. */
    target_machine_id: text("target_machine_id"),
    /**
     * Whose job it is, by email in lower case: a Board task's assignee, kept in step by triggers
     * from migration 0045, so no writer has to. Null when nobody has it. See lib/scope.ts.
     */
    person: text("person"),
    /** Who filed its Board task, who sees it too; set by a trigger when the job is inserted. */
    created_by: text("created_by"),
    /** Its repository's project, kept by triggers from migration 0047, so no writer has to. */
    project: text("project"),
    /** What kind of work it is, which picks its playbook; null when its source doesn't say. */
    kind: text("kind").$type<TaskKind>(),
    /** The agents its Board task asked for, one per role; null for one agent. See lib/agent-team.ts. */
    agent_team: jsonb("agent_team").$type<AgentTeam>(),
    /** The T3 provider instance and model this attempt's thread was launched with; null before a launch. */
    provider: text("provider"),
    model: text("model"),
    /** Where this attempt's thread was launched; null before a launch and for launches recorded before it was kept. */
    execution: text("execution").$type<Execution>(),
    /** Which playbooks this attempt's thread was told to follow, as lib/playbook-version.ts hashes them; null before a launch and for launches recorded before it was kept. */
    playbook_version: text("playbook_version"),
    /** How many minutes a stage of this attempt may stay quiet, where the repo's file set it at launch; see lib/repo-definition.ts. */
    quiet_minutes: jsonb("quiet_minutes").$type<QuietMinutes>(),
    /** What the ticket's override labels asked for at launch and each fallback the runner took instead; see lib/ticket-overrides.ts. */
    ticket_overrides: jsonb("ticket_overrides").$type<TicketRecord>(),
    session_id: text("session_id"),
    /** The Modal sandbox this attempt runs in; null when it runs in the machine's own T3. */
    sandbox_id: text("sandbox_id"),
    /** The Modal image a hibernated sandbox was snapshotted to; set while the job waits with no sandbox running. */
    sandbox_snapshot: text("sandbox_snapshot"),
    /** The runner-side CODEX_HOME whose ChatGPT login the sandbox holds; one job per slot. */
    codex_slot: text("codex_slot"),
    /** The agent's assessment from its latest pr report on this attempt; rows from before the six checks were dropped keep that shape, so read it with parseAssessment. */
    merge_assessment: jsonb("merge_assessment").$type<AssessmentInput>(),
    /** The pr stage event merge_assessment came from; its screenshots are stored under it (job_screenshots). */
    assessment_event_id: text("assessment_event_id"),
    /** The runner's latest merge decision while the job sits in pr; see lib/merge-decision.ts. */
    merge_decision: jsonb("merge_decision").$type<MergeDecision>(),
    /** The latest evidence for the current attempt, without output; job_evidence keeps every commit's. See lib/evidence.ts. */
    evidence: jsonb("evidence").$type<EvidenceSummary>(),
    /** When the owner dismissed the job from the inbox; a failure newer than this shows again. */
    dismissed_at: ts("dismissed_at"),
    /** Review feedback already handed to the thread, from the panel or GitHub; the replay guard for request_changes. */
    delivered_feedback_ids: jsonb("delivered_feedback_ids").$type<string[]>().notNull().default([]),
    /** When the owner archived the finished job off the panel; a stage newer than this shows it again. See lib/archive.ts. */
    archived_at: ts("archived_at"),
    archived_by: text("archived_by"),
    claimed_at: ts("claimed_at").notNull(),
    updated_at: ts("updated_at").notNull(),
  },
  (t) => [
    index("jobs_claimed_at_idx").on(t.claimed_at),
    uniqueIndex("jobs_codex_slot_idx").on(t.codex_slot).where(sql`${t.codex_slot} is not null`),
    check("jobs_id_check", sql`${t.id} = ${t.source}::text || ':' || ${t.external_id}`),
  ],
);

/** Work written on the Board; see lib/tasks.ts for its statuses. The board source turns a ready one into a job. */
export const tasks = pgTable(
  "tasks",
  {
    /** The request id the form chose, so a double submit files one task. */
    id: text("id").primaryKey(),
    /** The order tasks were filed in, over every repository; people see `key`. */
    number: integer("number").generatedAlwaysAsIdentity().notNull().unique(),
    /** PF-12: the prefix of the repository it was filed for and that prefix's next number. A trigger of migration 0049 sets it, and it never changes, since branches and links carry it. */
    key: text("key").notNull().default("").unique(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    status: text("status").$type<TaskStatus>().notNull(),
    /** What a task needs before it can start; see lib/task-kinds.ts. Null until someone says. */
    kind: text("kind").$type<TaskKind>(),
    done_when: text("done_when"),
    /** A writer, reviewer and tester instead of one agent; null for one. */
    agent_team: jsonb("agent_team").$type<AgentTeam>(),
    /** The harness, place and repository asked for, by the names lib/ticket-overrides.ts matches. */
    overrides: jsonb("overrides").$type<SourceOverrides>().notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    /** Whose task it is, by email: it runs on that person's machines with their settings. A member sees the ones they have and the ones they filed. */
    assignee: text("assignee"),
    /** The only machine that may run it; null lets any runner take it. */
    machine_id: text("machine_id"),
    /** The GitHub issue it was imported from (lib/issue-intake.ts); null for one written on the Board. */
    issue_url: text("issue_url"),
    /** Which filing of that issue this is: one more each time it comes back after its task was done. Code from before rounds writes 1, so it still conflicts with the first task. */
    issue_round: integer("issue_round").notNull().default(1),
    /** The issue's text as a person last let it in, by labelling or accepting; null on a task from before it was kept. */
    issue_text: jsonb("issue_text").$type<IssueText>(),
    /** Newer text of the issue that nobody accepted yet. */
    issue_edit: jsonb("issue_edit").$type<IssueEdit>(),
    created_by: text("created_by").notNull(),
    /** The project of its job, or of the repository it would go to while it has none; kept by triggers from migration 0047. */
    project: text("project"),
    created_at: ts("created_at").notNull().defaultNow(),
    updated_at: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("tasks_status_idx").on(t.status, t.number),
    unique("tasks_issue_url_round_unique").on(t.issue_url, t.issue_round),
    check("tasks_status_check", sql`${t.status} in (${sql.raw(TASK_STATUSES.map((s) => `'${s}'`).join(", "))})`),
  ],
);

/** The last number the trigger of migration 0049 gave out per task prefix. By prefix, not repository, so one that moves to another repository never repeats a key. */
export const taskCounters = pgTable("task_counters", {
  prefix: text("prefix").primaryKey(),
  last: integer("last").notNull(),
});

/** What the factory and the owner said on a task: questions, answers and notes. */
export const taskComments = pgTable(
  "task_comments",
  {
    id: text("id").primaryKey(),
    task_id: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    author: text("author").notNull(),
    body: text("body").notNull(),
    /** On an owner's answer, the stage event that asked; null on what the factory wrote. */
    answers: text("answers"),
    created_at: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("task_comments_task_idx").on(t.task_id, t.created_at)],
);

/**
 * Who holds each Codex login slot: a job or an onboarding agent run. The slot is the primary key,
 * so one holder at a time across both. Triggers from migration 0032 keep it in step with
 * jobs.codex_slot and a repo's onboarding_detail run slot: setting either to a slot someone else
 * holds fails with a unique violation, and clearing it releases the slot. Onboarding records its
 * agent run with the slot before it creates the sandbox; see runner/onboarding.ts.
 */
export const codexSlotLeases = pgTable(
  "codex_slot_leases",
  {
    slot: text("slot").primaryKey(),
    holder_kind: text("holder_kind").$type<"job" | "onboarding">().notNull(),
    /** The job's id, or the repo an onboarding run is for. */
    holder_id: text("holder_id").notNull(),
    leased_at: ts("leased_at").notNull().defaultNow(),
  },
  (t) => [check("codex_slot_leases_holder_kind_check", sql`${t.holder_kind} in ('job', 'onboarding')`)],
);

/**
 * The checks run at one commit of a job, from an evidence event (lib/evidence.ts). One row per job
 * and commit: a later run at the same commit replaces it, except that a run with uncommitted
 * changes never replaces a clean one, since it says nothing about the commit.
 */
export const jobEvidence = pgTable(
  "job_evidence",
  {
    job_key: text("job_key").notNull(),
    sha: text("sha").notNull(),
    attempt: integer("attempt").notNull(),
    repo: text("repo").notNull(),
    clean: boolean("clean").notNull(),
    producer: text("producer").$type<Producer>().notNull(),
    source: text("source").$type<CheckSource>().notNull(),
    checks: jsonb("checks").$type<EvidenceCheck[]>().notNull(),
    event_id: text("event_id").notNull(),
    recorded_at: ts("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.job_key, t.sha] }), index("job_evidence_job_recorded_idx").on(t.job_key, t.recorded_at)],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * One screenshot a pr report's assessment attached (lib/screenshots.ts), keyed by that stage event
 * and the file it names, so the panel finds the current assessment's images from jobs.stage_event_id.
 */
export const jobScreenshots = pgTable(
  "job_screenshots",
  {
    stage_event_id: text("stage_event_id").notNull(),
    file: text("file").notNull(),
    job_key: text("job_key").notNull(),
    content_type: text("content_type").$type<ScreenshotType>().notNull(),
    bytes: bytea("bytes").notNull(),
    event_id: text("event_id").notNull(),
    recorded_at: ts("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.stage_event_id, t.file] }), index("job_screenshots_job_idx").on(t.job_key)],
);

/** An image added to a task's description, which embeds it by id (lib/tasks.ts). */
export const taskImages = pgTable("task_images", {
  id: text("id").primaryKey(),
  filename: text("filename").notNull(),
  content_type: text("content_type").notNull(),
  bytes: bytea("bytes").notNull(),
  created_at: ts("created_at").notNull().defaultNow(),
});

/** Every webhook delivery, keyed by its id, so a redelivery is recognised and changes nothing. */
export const webhookDeliveries = pgTable("webhook_deliveries", {
  delivery_id: text("delivery_id").primaryKey(),
  source: text("source").notNull(),
  event: text("event").notNull(),
  received_at: ts("received_at").notNull(),
  payload: jsonb("payload").notNull(),
});

export const intentKind = pgEnum("intent_kind", [
  "claim",
  "stop",
  "answer",
  "merged",
  "recheck_conflicts",
  "open_t3",
  "approve_merge",
  "request_changes",
  "close_job",
  "onboard_repo",
  "rebuild_repo_image",
  "repo_push",
  "retry_stop",
  "retry_job",
  "main_ci_failed",
  "slack_test",
]);

/**
 * What a webhook asks the runner to do. Webhooks only record these; the runner acts on each one
 * through the same idempotent code its timer and startup reconcile use, then sets handled_at.
 * The panel records open_t3 itself; its result holds a one-time T3 pairing link until the panel
 * shows it or it expires. The inbox records approve_merge, request_changes and close_job; a
 * human's GitHub review records request_changes too. Their detail is JSON; see lib/inbox.ts.
 * The Repositories page records onboard_repo and rebuild_repo_image with the repo as detail; a push
 * to a default branch records repo_push with the repo and the changed files (lib/webhooks.ts).
 * Nothing records slack_test any more: the panel sends Slack's messages itself (lib/slack-notifier.ts).
 */
export const intents = pgTable(
  "intents",
  {
    id: text("id").primaryKey(),
    kind: intentKind("kind").notNull(),
    job_id: text("job_id").$type<JobId>(),
    pr_url: text("pr_url"),
    detail: text("detail"),
    created_at: ts("created_at").notNull(),
    handled_at: ts("handled_at"),
    attempts: integer("attempts").notNull().default(0),
    retry_at: ts("retry_at"),
    result: text("result"),
    /** The machine working on the intent; another machine may take it once lease_until has passed. */
    leased_by: text("leased_by"),
    lease_until: ts("lease_until"),
  },
  (t) => [index("intents_open_idx").on(t.handled_at, t.created_at)],
);

/** One row per machine that handled a broadcast intent, so each machine acts on it exactly once. */
export const intentReceipts = pgTable(
  "intent_receipts",
  {
    intent_id: text("intent_id")
      .notNull()
      .references(() => intents.id, { onDelete: "cascade" }),
    machine_id: text("machine_id").notNull(),
    handled_at: ts("handled_at").notNull(),
    result: text("result"),
  },
  (t) => [primaryKey({ columns: [t.intent_id, t.machine_id] })],
);

export const machines = pgTable("machines", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  last_seen_at: ts("last_seen_at").notNull(),
  heartbeat: jsonb("heartbeat").notNull(),
  inventory: jsonb("inventory"),
  inventory_at: ts("inventory_at"),
  /** Whose machine it is, by email; it then runs their jobs and those nobody has. Set on the Machines page, never by the runner; see lib/machine-owner.ts. */
  person: text("person"),
  /** Its person is an admin, so it also runs jobs of projects they have no role in. The runner can't read that from FACTORY_ADMIN_EMAILS. */
  any_project: boolean("any_project").notNull().default(true),
  /** Everyone sees it, and it runs the jobs of whoever has no machine. An admin says so on the Machines page. */
  shared: boolean("shared").notNull().default(false),
  /** The project it is shared with: its people see it, and it runs that project's jobs of whoever has no machine. */
  project: text("project").references(() => projects.id, { onDelete: "set null" }),
  /** Whose machine it was when it was shared with the project, for them alone to take back; null for one that was nobody's. */
  lent_by: text("lent_by"),
  /** How many jobs it runs at once, set on the Machines page; null leaves it to maxInFlight in its config. See lib/machine-jobs.ts. */
  max_jobs: integer("max_jobs"),
  /** When the Machines page asked its runner to uninstall itself; see lib/machine-uninstall.ts. */
  uninstall_asked_at: ts("uninstall_asked_at"),
  /** When its runner said it had. Read it with isUninstalled, since the machine may be back. */
  uninstalled_at: ts("uninstalled_at"),
}, (t) => [
  check("machines_max_jobs_check", sql`${t.max_jobs} between 1 and 20`),
  check("machines_shared_check", sql`not (${t.shared} and ${t.person} is not null)`),
  check("machines_project_check", sql`${t.project} is null or (${t.person} is null and not ${t.shared})`),
]);

/**
 * The key each machine's runner signs in to the panel with; see lib/machine-keys.ts. Its own table,
 * since `machines` rows go to browsers. Only hashes are kept, and deleting a row revokes the key.
 */
export const machineKeys = pgTable("machine_keys", {
  machine_id: text("machine_id")
    .primaryKey()
    .references(() => machines.id, { onDelete: "cascade" }),
  key_hash: text("key_hash").notNull().unique(),
  /** Of the token its hooks and sandboxes report to ingest with, which is derived from the key and opens nothing else. */
  report_hash: text("report_hash").notNull().unique(),
  created_at: ts("created_at").notNull().defaultNow(),
  /** The email of whoever issued it. */
  created_by: text("created_by").notNull(),
});

/**
 * Machines that ask to be connected, until someone signed in says on the Machines page that one is
 * theirs; see lib/machine-requests.ts. Anyone can write a row, so nothing here counts until then.
 */
export const machineRequests = pgTable("machine_requests", {
  /** What the machine and the page both show; it follows from key_hash. */
  code: text("code").primaryKey(),
  machine_id: text("machine_id").notNull(),
  /** What the machine calls itself, and the system it runs. */
  name: text("name").notNull(),
  system: text("system").notNull(),
  /** Of the key the machine made for itself; the key never leaves it. */
  key_hash: text("key_hash").notNull(),
  report_hash: text("report_hash").notNull(),
  created_at: ts("created_at").notNull().defaultNow(),
});

/** Factory-wide settings the panel edits; the one row has id "factory". */
export const settings = pgTable("settings", {
  id: text("id").primaryKey(),
  /** The T3 provider instance new threads start on. */
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  /** Where runners start new threads; see lib/execution.ts. */
  execution: text("execution").$type<Execution>().notNull().default(DEFAULT_EXECUTION),
  updated_at: ts("updated_at").notNull(),
  /** The owner's email. */
  updated_by: text("updated_by").notNull(),
});

/** Where Slack notifications go and which events send one; the one row has id "factory". See lib/notifications.ts. */
export const notificationSettings = pgTable("notification_settings", {
  id: text("id").primaryKey(),
  /** Read with parseNotificationConfig, so a row saved by an older panel still parses. */
  config: jsonb("config").$type<NotificationConfig>().notNull(),
  updated_at: ts("updated_at").notNull(),
  /** The owner's email. */
  updated_by: text("updated_by").notNull(),
});

/** Whose Slack account is whose, as each person connected it; see lib/slack-accounts.ts. What they may do is read fresh from their membership. */
export const slackAccounts = pgTable(
  "slack_accounts",
  {
    /** In lower case, as the session's address is compared. */
    email: text("email").primaryKey(),
    /** The Slack member id, which one person has. */
    slack_user_id: text("slack_user_id").notNull().unique(),
    /** Their Slack name when they connected, only to show. */
    slack_name: text("slack_name"),
    connected_at: ts("connected_at").notNull(),
  },
  (t) => [check("slack_accounts_email_lower_check", sql`${t.email} = lower(${t.email})`)],
);

/** The code someone types in Slack to connect it, one each, good once and for ten minutes. Only its hash is kept. */
export const slackCodes = pgTable("slack_codes", {
  email: text("email").primaryKey(),
  code_hash: text("code_hash").notNull().unique(),
  created_at: ts("created_at").notNull(),
});

/** Holds the notifier's one row, "factory": no pass starts before `busy_until`, so two never run at once and Slack's Retry-After is kept. */
export const slackPasses = pgTable("slack_passes", {
  id: text("id").primaryKey(),
  busy_until: ts("busy_until").notNull(),
});

/**
 * One Slack message per notification event (lib/slack.ts) and place it goes to: `messageId` of the
 * event and the person, or the event alone in a channel. So another pass never posts it twice. The
 * panel inserts the row in `posting` before it posts, then records where the message went; an
 * `open` message is updated while its event changes and once more, to `resolved`, when its event
 * goes away.
 */
export const slackMessages = pgTable(
  "slack_messages",
  {
    id: text("id").primaryKey(),
    /** Whose direct message it is, by email; null in a channel. */
    person: text("person"),
    job_id: text("job_id").$type<JobId>().notNull(),
    kind: text("kind").$type<NotifyKind>().notNull(),
    state: text("state").$type<SlackMessageState>().notNull(),
    channel: text("channel"),
    ts: text("ts"),
    /** A hash of the message last sent, so an unchanged event is not updated again. */
    fingerprint: text("fingerprint"),
    /** What the resolved message says happened; null while open. */
    resolution: text("resolution"),
    created_at: ts("created_at").notNull(),
    updated_at: ts("updated_at").notNull(),
    resolved_at: ts("resolved_at"),
  },
  (t) => [
    index("slack_messages_state_idx").on(t.state),
    index("slack_messages_job_idx").on(t.job_id),
    check("slack_messages_state_check", sql`${t.state} in ('posting', 'open', 'resolved')`),
  ],
);

export const onboardingState = pgEnum("onboarding_state", ONBOARDING_STATES);

/**
 * The repositories the factory works in, and per repo its merge policy and launch defaults; see
 * lib/repositories.ts. A repo with no row merges nothing and runs on Settings.
 */
export const repoSettings = pgTable(
  "repo_settings",
  {
    /** The GitHub full name, owner/name. */
    repo: text("repo").primaryKey(),
    /** The name the panel and the Repository label show; null means the name part of repo. */
    display_name: text("display_name"),
    /** What the keys of its new tasks start with; a trigger of migration 0049 makes one from the name when none is given. */
    task_prefix: text("task_prefix").notNull().default("").unique(),
    /** Where an issue without a Repository label goes; at most one row, and it must be enabled. */
    is_default: boolean("is_default").notNull().default(false),
    /** A disabled repo takes no new jobs; a Repository label naming it goes to the default. */
    enabled: boolean("enabled").notNull().default(true),
    /** The T3 provider instance this repo's jobs start on without a Harness label; null means Settings. */
    provider: text("provider"),
    /** Where this repo's jobs run without a Runs on label; null means Settings. */
    execution: text("execution").$type<Execution>(),
    /** The branch jobs start from and pull requests target; null means main. See lib/base-branch.ts. */
    base_branch: text("base_branch"),
    autonomy: text("autonomy").$type<Autonomy>().notNull().default("off"),
    /** What a failing check on the base branch becomes (lib/ci-intake.ts): off files nothing, backlog files a task for a human to pull in, ready files one the factory starts. */
    ci_intake: text("ci_intake").$type<CiIntake>().notNull().default("off"),
    /** Whether it gets a task now and then to delete stale tests (lib/test-prune.ts); the modes mean the same. */
    test_prune: text("test_prune").$type<TestPrune>().notNull().default("off"),
    /** Globs a PR may not touch to merge on its own; null means the defaults. */
    protected_paths: jsonb("protected_paths").$type<string[]>(),
    /** Most additions plus deletions a PR may have to merge on its own; null means the default. */
    max_changed_lines: integer("max_changed_lines"),
    /** Whether a PR waits for and is held to Bugbot's review; false for a repo without Bugbot. */
    require_bugbot: boolean("require_bugbot").notNull().default(true),
    /** How many times an attempt's PR may go back to its thread for failed checks or Bugbot findings before a person gets it; 0 never does. See lib/pr-fixes.ts. */
    fix_rounds: integer("fix_rounds").notNull().default(0),
    /** Where onboarding stands (lib/onboarding.ts); null for a repo registered before onboarding existed. */
    onboarding_state: onboardingState("onboarding_state"),
    /** The recipe, its PR, check results, secret names (never values), the warm image and any run in flight. */
    onboarding_detail: jsonb("onboarding_detail").$type<OnboardingDetail>(),
    onboarding_started_at: ts("onboarding_started_at"),
    /** When onboarding_state last changed. */
    onboarding_at: ts("onboarding_at"),
    /** The project it belongs to, set by an admin; null leaves it to the admins. Triggers of migration 0047 copy it to its jobs and tasks. */
    project_id: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    updated_at: ts("updated_at").notNull(),
    updated_by: text("updated_by").notNull(),
  },
  (t) => [
    index("repo_settings_project_idx").on(t.project_id),
    uniqueIndex("repo_settings_one_default_idx").on(t.is_default).where(sql`${t.is_default}`),
    check("repo_settings_default_enabled_check", sql`not ${t.is_default} or ${t.enabled}`),
    check("repo_settings_task_prefix_check", sql`${t.task_prefix} ~ ${sql.raw(`'${TASK_PREFIX.source}'`)} and ${t.task_prefix} not in (${sql.raw(RESERVED_PREFIXES.map((p) => `'${p}'`).join(", "))})`),
  ],
);

/**
 * Repositories that belong together and the people on them; see lib/projects.ts. A repository is in at
 * most one (repo_settings.project_id); one in none is the admins' alone.
 */
export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    created_at: ts("created_at").notNull().defaultNow(),
    updated_at: ts("updated_at").notNull().defaultNow(),
    updated_by: text("updated_by").notNull(),
  },
  (t) => [uniqueIndex("projects_name_idx").on(sql`lower(${t.name})`)],
);

/** What each person may do in each project; see lib/auth/roles.ts. */
export const projectMembers = pgTable(
  "project_members",
  {
    project_id: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** In lower case, as the session's address is compared. */
    email: text("email").notNull(),
    role: text("role").$type<ProjectRole>().notNull(),
    /** Whether a member may approve a merge; false for an owner, who always may, and a viewer, who never does. */
    can_merge: boolean("can_merge").notNull().default(false),
    created_at: ts("created_at").notNull().defaultNow(),
    updated_at: ts("updated_at").notNull().defaultNow(),
    /** The email of whoever saved it, from the session. */
    updated_by: text("updated_by").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.project_id, t.email] }),
    index("project_members_email_idx").on(t.email),
    check("project_members_email_lower_check", sql`${t.email} = lower(${t.email})`),
    check("project_members_role_check", sql`${t.role} in ('owner', 'member', 'viewer')`),
    check("project_members_merge_check", sql`${t.role} = 'member' or not ${t.can_merge}`),
  ],
);

/** The admins added on the Team page; those in FACTORY_ADMIN_EMAILS have no row. See lib/members.ts. */
export const members = pgTable(
  "members",
  {
    /** In lower case, as the session's address is compared. */
    email: text("email").primaryKey(),
    /** Only admins since migration 0047, which moved everyone else to project_members. */
    role: text("role").$type<"admin">().notNull(),
    /** Unused since migration 0047. Kept, with a default, for a panel deployed before that. */
    can_merge: boolean("can_merge").notNull().default(false),
    created_at: ts("created_at").notNull().defaultNow(),
    updated_at: ts("updated_at").notNull().defaultNow(),
    /** The email of the admin who saved it, from the session. */
    updated_by: text("updated_by").notNull(),
  },
  (t) => [
    check("members_email_lower_check", sql`${t.email} = lower(${t.email})`),
    check("members_viewer_merge_check", sql`${t.role} = 'member' or not ${t.can_merge}`),
  ],
);

/** What one person's jobs start on; null leaves it to the factory's settings. See lib/person-settings.ts. */
export const personSettings = pgTable(
  "person_settings",
  {
    email: text("email").primaryKey(),
    provider: text("provider"),
    model: text("model"),
    execution: text("execution").$type<Execution>(),
    /** The repository their new tasks go to when they name none. */
    default_repo: text("default_repo"),
    updated_at: ts("updated_at").notNull(),
  },
  (t) => [check("person_settings_harness_check", sql`(${t.provider} is null) = (${t.model} is null)`)],
);

/** One person's choices for one repository, over what the factory's registry says. */
export const personRepos = pgTable(
  "person_repos",
  {
    email: text("email").notNull(),
    repo: text("repo").notNull(),
    /** Left out of what their new tasks can pick. */
    hidden: boolean("hidden").notNull().default(false),
    provider: text("provider"),
    execution: text("execution").$type<Execution>(),
    updated_at: ts("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.email, t.repo] })],
);

export const auditAction = pgEnum("audit_action", ["merge_requested", "merge_succeeded", "merge_failed", "sandbox_login_failed", "merge_decided", "override_fallback", "follow_up_filed", "review_dropped", "job_archived", "job_unarchived"]);
export const auditResult = pgEnum("audit_result", ["ok", "head_moved", "not_mergeable", "refused", "error"]);

/** Who asked the factory to change something outside it, and what happened. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    at: ts("at").notNull(),
    /** The owner's email from the session. */
    actor: text("actor").notNull(),
    action: auditAction("action").notNull(),
    job_id: text("job_id").notNull().$type<JobId>(),
    /** The PR URL. */
    target: text("target").notNull(),
    head_sha: text("head_sha").notNull(),
    /** Null on a request; set on its outcome. */
    result: auditResult("result"),
    /** GitHub's message, or why the panel refused. */
    detail: text("detail"),
  },
  (t) => [index("audit_log_job_at_idx").on(t.job_id, t.at)],
);

export type EventRow = typeof events.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type AgentRow = typeof agents.$inferSelect;
export type JobRow = typeof jobs.$inferSelect;
export type TaskRow = typeof tasks.$inferSelect;
export type TaskCommentRow = typeof taskComments.$inferSelect;
export type IntentRow = typeof intents.$inferSelect;
export type IntentKind = IntentRow["kind"];
export type MachineRow = typeof machines.$inferSelect;
export type SettingsRow = typeof settings.$inferSelect;
export type RepoSettingsRow = typeof repoSettings.$inferSelect;
export type MemberRow = typeof members.$inferSelect;
export type PersonSettingsRow = typeof personSettings.$inferSelect;
export type PersonRepoRow = typeof personRepos.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type JobEvidenceRow = typeof jobEvidence.$inferSelect;
export type NotificationSettingsRow = typeof notificationSettings.$inferSelect;
export type SlackAccountRow = typeof slackAccounts.$inferSelect;
export type SlackMessageRow = typeof slackMessages.$inferSelect;
