ALTER TABLE "agents" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "shared" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "created_by" text;--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_shared_check" CHECK (not ("machines"."shared" and "machines"."person" is not null));--> statement-breakpoint
UPDATE "tasks" SET "created_by" = lower("created_by") WHERE "created_by" <> lower("created_by") AND "created_by" NOT LIKE 'github:%';--> statement-breakpoint
UPDATE "jobs" SET "created_by" = "tasks"."created_by" FROM "tasks" WHERE "jobs"."id" = 'board:' || "tasks"."id";--> statement-breakpoint
UPDATE "runs" SET "created_by" = "jobs"."created_by" FROM "jobs" WHERE "runs"."job_key" = "jobs"."key" AND "jobs"."created_by" IS NOT NULL;--> statement-breakpoint
UPDATE "agents" SET "created_by" = "runs"."created_by" FROM "runs" WHERE "agents"."session_id" = "runs"."session_id" AND "runs"."created_by" IS NOT NULL;--> statement-breakpoint
CREATE FUNCTION "tasks_created_by_lower"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."created_by" := lower(NEW."created_by");
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "tasks_created_by_lower" BEFORE INSERT ON "tasks"
	FOR EACH ROW WHEN (NEW."created_by" NOT LIKE 'github:%') EXECUTE FUNCTION "tasks_created_by_lower"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "jobs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- The row lock makes a reassignment that is under way finish first, so the job can't keep the old person.
	SELECT "assignee", "created_by" INTO NEW."person", NEW."created_by" FROM "tasks" WHERE "id" = NEW."external_id" FOR SHARE;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "jobs_runs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "runs" SET "person" = NEW."person", "created_by" = NEW."created_by"
		WHERE "job_key" = NEW."key" AND ("person", "created_by") IS DISTINCT FROM (NEW."person", NEW."created_by");
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "runs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."person" := NULL;
	NEW."created_by" := NULL;
	SELECT "person", "created_by" INTO NEW."person", NEW."created_by" FROM "jobs" WHERE "key" = NEW."job_key";
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "runs_agents_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "agents" SET "person" = NEW."person", "created_by" = NEW."created_by"
		WHERE "session_id" = NEW."session_id" AND ("person", "created_by") IS DISTINCT FROM (NEW."person", NEW."created_by");
	RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER "runs_agents_person_update" ON "runs";--> statement-breakpoint
CREATE TRIGGER "runs_agents_person_update" AFTER UPDATE ON "runs"
	FOR EACH ROW WHEN ((OLD."person", OLD."created_by") IS DISTINCT FROM (NEW."person", NEW."created_by")) EXECUTE FUNCTION "runs_agents_person"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "agents_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."person" := NULL;
	NEW."created_by" := NULL;
	SELECT "person", "created_by" INTO NEW."person", NEW."created_by" FROM "runs" WHERE "session_id" = NEW."session_id";
	RETURN NEW;
END $$;
