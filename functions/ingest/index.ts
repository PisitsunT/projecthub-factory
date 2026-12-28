import { timingSafeEqual } from "node:crypto";
import { attachDatabasePool } from "@neon/functions";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../../db/schema";
import { ingestBodySchema } from "../../lib/events";
import { ingest } from "../../lib/ingest";
import { applyIssueChange, issueChange, type IssueChange } from "../../lib/issue-intake";
import { bearer } from "../../lib/machine-key";
import { machineOfReport } from "../../lib/machine-keys";
import { isJobSource, sourceFor } from "../../lib/sources";
import type { JobSource } from "../../lib/sources/types";
import { checkSuiteIntent, eventRepo, githubIntent, githubPushIntent, verifyGithub, type IntentDraft } from "../../lib/webhooks";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);
const db = drizzle(pool, { schema });

/**
 * Who reports: a machine by its report token, or anyone with the shared FACTORY_INGEST_SECRET, which
 * machines without a key still use until the owner unsets it. Null is nobody.
 */
async function reporter(request: Request): Promise<{ machine: string | null } | null> {
  const given = bearer(request.headers);
  const machine = await machineOfReport(db, given);
  if (machine) return { machine };
  const shared = process.env.FACTORY_INGEST_SECRET;
  if (!shared) return null;
  const [a, b] = [Buffer.from(given), Buffer.from(shared)];
  return a.length === b.length && timingSafeEqual(a, b) ? { machine: null } : null;
}

/**
 * Stores the delivery, the intents it implies and what a GitHub issue changes in the backlog, in one
 * transaction. A delivery id seen before stores nothing, so a redelivery or replay has no effect.
 */
async function record(source: string, deliveryId: string, event: string, payload: unknown, drafts: IntentDraft | null | readonly (IntentDraft | null)[], issue: IssueChange | null = null) {
  const all = (Array.isArray(drafts) ? drafts : [drafts]).filter((d): d is IntentDraft => d !== null);
  return db.transaction(async (tx) => {
    const now = new Date();
    const fresh = await tx
      .insert(schema.webhookDeliveries)
      .values({ delivery_id: `${source}:${deliveryId}`, source, event, received_at: now, payload })
      .onConflictDoNothing()
      .returning({ id: schema.webhookDeliveries.delivery_id });
    if (fresh.length === 0) return { duplicate: true, intent: null };
    for (const intent of all) {
      const [byPr] = intent.prUrl && !intent.jobId
        ? await tx.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.pr_url, intent.prUrl))
        : [];
      await tx.insert(schema.intents).values({
        id: `${source}:${intent.key ?? deliveryId}`,
        kind: intent.kind,
        job_id: intent.jobId ?? byPr?.id,
        pr_url: intent.prUrl,
        detail: intent.detail,
        created_at: now,
      }).onConflictDoNothing();
    }
    const task = issue && (await applyIssueChange(tx, issue));
    return { duplicate: false, intent: all.map((i) => i.kind).join(",") || null, ...(task && { task }) };
  });
}

async function sourceWebhook(source: JobSource, request: Request) {
  const { webhook } = sourceFor(source);
  const secret = webhook && process.env[webhook.secretEnv];
  // A source that is off has no secret, and nothing may be verified against an empty one.
  if (!webhook || !secret) return Response.json({ error: "not found" }, { status: 404 });
  const raw = await request.text();
  const verdict = webhook.verify(raw, request.headers, secret);
  if (!verdict.ok) return Response.json({ error: verdict.reason }, { status: 401 });
  const deliveryId = request.headers.get(webhook.deliveryHeader);
  if (!deliveryId) return Response.json({ error: `missing ${webhook.deliveryHeader}` }, { status: 400 });
  const body = JSON.parse(raw) as unknown;
  const intent = webhook.intent(body, process.env);
  return Response.json(await record(source, deliveryId, request.headers.get(webhook.eventHeader) ?? "?", body, intent));
}

async function githubWebhook(request: Request) {
  const raw = await request.text();
  const verdict = verifyGithub(raw, request.headers.get("x-hub-signature-256"), process.env.GITHUB_APP_WEBHOOK_SECRET);
  if (!verdict.ok) return Response.json({ error: verdict.reason }, { status: 401 });
  const deliveryId = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event") ?? "?";
  if (!deliveryId) return Response.json({ error: "missing X-GitHub-Delivery" }, { status: 400 });
  const body = JSON.parse(raw) as unknown;
  const base = await namedBase(eventRepo(event, body));
  return Response.json(
    await record("github", deliveryId, event, body, [githubIntent(event, body, base), githubPushIntent(event, body, base), checkSuiteIntent(event, body, base)], issueChange(event, body)),
  );
}

/** The base branch the owner named for the repo; null when they named none or the repo is not registered. */
async function namedBase(repo: string | null) {
  if (!repo) return null;
  const { repo: name, base_branch } = schema.repoSettings;
  const [row] = await db.select({ base: base_branch }).from(schema.repoSettings).where(sql`lower(${name}) = lower(${repo})`);
  return row?.base ?? null;
}

async function ingestEvents(request: Request) {
  const from = await reporter(request);
  if (!from) return Response.json({ error: "unauthorized" }, { status: 401 });
  const json = await request.json().catch(() => undefined);
  const parsed = ingestBodySchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: "invalid body", issues: parsed.error.issues }, { status: 400 });
  }
  return Response.json(await ingest(db, parsed.data, from.machine));
}

const ROUTES: Record<string, (request: Request) => Promise<Response>> = {
  "/ingest": ingestEvents,
  "/webhooks/github": githubWebhook,
};

const handler = {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const source = /^\/webhooks\/([^/]+)$/.exec(path)?.[1];
    const route = ROUTES[path] ?? (source && isJobSource(source) ? (req: Request) => sourceWebhook(source, req) : undefined);
    if (!route || request.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });
    try {
      return await route(request);
    } catch (error) {
      console.error(error);
      return Response.json({ error: "could not handle the request" }, { status: 500 });
    }
  },
};

export default handler;
