CREATE TABLE "person_repos" (
	"email" text NOT NULL,
	"repo" text NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"provider" text,
	"execution" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "person_repos_email_repo_pk" PRIMARY KEY("email","repo")
);
--> statement-breakpoint
CREATE TABLE "person_settings" (
	"email" text PRIMARY KEY NOT NULL,
	"provider" text,
	"model" text,
	"execution" text,
	"default_repo" text,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "person_settings_harness_check" CHECK (("person_settings"."provider" is null) = ("person_settings"."model" is null))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "person" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "person" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "person" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "person" text;--> statement-breakpoint
CREATE INDEX "runs_job_key_idx" ON "runs" USING btree ("job_key");--> statement-breakpoint
UPDATE "tasks" SET "assignee" = lower("assignee") WHERE "assignee" <> lower("assignee");--> statement-breakpoint
UPDATE "jobs" SET "person" = "tasks"."assignee" FROM "tasks" WHERE "jobs"."id" = 'board:' || "tasks"."id" AND "tasks"."assignee" IS NOT NULL;--> statement-breakpoint
UPDATE "runs" SET "person" = "jobs"."person" FROM "jobs" WHERE "runs"."job_key" = "jobs"."key" AND "jobs"."person" IS NOT NULL;--> statement-breakpoint
UPDATE "agents" SET "person" = "runs"."person" FROM "runs" WHERE "agents"."session_id" = "runs"."session_id" AND "runs"."person" IS NOT NULL;--> statement-breakpoint
CREATE FUNCTION "tasks_assignee_lower"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."assignee" := lower(NEW."assignee");
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "tasks_assignee_lower" BEFORE INSERT OR UPDATE OF "assignee" ON "tasks"
	FOR EACH ROW EXECUTE FUNCTION "tasks_assignee_lower"();
--> statement-breakpoint
CREATE FUNCTION "tasks_job_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "jobs" SET "person" = NEW."assignee" WHERE "id" = 'board:' || NEW."id" AND "person" IS DISTINCT FROM NEW."assignee";
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "tasks_job_person" AFTER UPDATE OF "assignee" ON "tasks"
	FOR EACH ROW WHEN (OLD."assignee" IS DISTINCT FROM NEW."assignee") EXECUTE FUNCTION "tasks_job_person"();
--> statement-breakpoint
CREATE FUNCTION "jobs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- The row lock makes a reassignment that is under way finish first, so the job can't keep the old person.
	SELECT "assignee" INTO NEW."person" FROM "tasks" WHERE "id" = NEW."external_id" FOR SHARE;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "jobs_person" BEFORE INSERT ON "jobs"
	FOR EACH ROW WHEN (NEW."source"::text = 'board' AND NEW."person" IS NULL) EXECUTE FUNCTION "jobs_person"();
--> statement-breakpoint
CREATE FUNCTION "jobs_runs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "runs" SET "person" = NEW."person" WHERE "job_key" = NEW."key" AND "person" IS DISTINCT FROM NEW."person";
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "jobs_runs_person_insert" AFTER INSERT ON "jobs"
	FOR EACH ROW EXECUTE FUNCTION "jobs_runs_person"();
--> statement-breakpoint
CREATE TRIGGER "jobs_runs_person_update" AFTER UPDATE OF "person" ON "jobs"
	FOR EACH ROW WHEN (OLD."person" IS DISTINCT FROM NEW."person") EXECUTE FUNCTION "jobs_runs_person"();
--> statement-breakpoint
CREATE FUNCTION "runs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."person" := (SELECT "person" FROM "jobs" WHERE "key" = NEW."job_key");
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "runs_person" BEFORE INSERT OR UPDATE OF "job_key" ON "runs"
	FOR EACH ROW EXECUTE FUNCTION "runs_person"();
--> statement-breakpoint
CREATE FUNCTION "runs_agents_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "agents" SET "person" = NEW."person" WHERE "session_id" = NEW."session_id" AND "person" IS DISTINCT FROM NEW."person";
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "runs_agents_person_insert" AFTER INSERT ON "runs"
	FOR EACH ROW EXECUTE FUNCTION "runs_agents_person"();
--> statement-breakpoint
CREATE TRIGGER "runs_agents_person_update" AFTER UPDATE ON "runs"
	FOR EACH ROW WHEN (OLD."person" IS DISTINCT FROM NEW."person") EXECUTE FUNCTION "runs_agents_person"();
--> statement-breakpoint
CREATE FUNCTION "agents_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."person" := (SELECT "person" FROM "runs" WHERE "session_id" = NEW."session_id");
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "agents_person" BEFORE INSERT ON "agents"
	FOR EACH ROW EXECUTE FUNCTION "agents_person"();
