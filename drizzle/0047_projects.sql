CREATE TABLE "project_members" (
	"project_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"can_merge" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "project_members_project_id_email_pk" PRIMARY KEY("project_id","email"),
	CONSTRAINT "project_members_email_lower_check" CHECK ("project_members"."email" = lower("project_members"."email")),
	CONSTRAINT "project_members_role_check" CHECK ("project_members"."role" in ('owner', 'member', 'viewer')),
	CONSTRAINT "project_members_merge_check" CHECK ("project_members"."role" = 'member' or not "project_members"."can_merge")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "project" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "project" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "any_project" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "project" text;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "lent_by" text;--> statement-breakpoint
ALTER TABLE "repo_settings" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "project" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "project" text;--> statement-breakpoint
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_members_email_idx" ON "project_members" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_name_idx" ON "projects" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_project_projects_id_fk" FOREIGN KEY ("project") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_settings" ADD CONSTRAINT "repo_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "repo_settings_project_idx" ON "repo_settings" USING btree ("project_id");--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_project_check" CHECK ("machines"."project" is null or ("machines"."person" is null and not "machines"."shared"));--> statement-breakpoint
-- The project of the repository a task asks for: taskRepo in lib/tasks.ts, over labelMatches in lib/repo-name.ts.
-- Volatile, so in a trigger it reads what the locks before it waited for.
CREATE FUNCTION "task_project"("asked" jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
	wanted text;
	hits integer;
	hit_enabled boolean;
	hit_project text;
BEGIN
	IF jsonb_typeof("asked"->'repository') = 'array' AND jsonb_array_length("asked"->'repository') = 1 THEN
		wanted := lower("asked"->'repository'->>0);
		SELECT count(*), bool_and(m."enabled"), max(m."project_id") INTO hits, hit_enabled, hit_project FROM (
			SELECT r."enabled", r."project_id", r.nth, min(r.nth) OVER () AS first FROM (
				SELECT "enabled", "project_id", CASE
					WHEN lower(coalesce("display_name", substr("repo", strpos("repo", '/') + 1))) = wanted THEN 1
					WHEN lower(substr("repo", strpos("repo", '/') + 1)) = wanted THEN 2
					WHEN lower("repo") = wanted THEN 3
				END AS nth FROM "repo_settings"
			) r WHERE r.nth IS NOT NULL
		) m WHERE m.nth = m.first;
		IF hits = 1 AND hit_enabled THEN
			RETURN hit_project;
		END IF;
	END IF;
	RETURN (SELECT "project_id" FROM "repo_settings" WHERE "is_default");
END $$;
--> statement-breakpoint
CREATE FUNCTION "tasks_project"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- The row locks make a change of project that is under way finish first, so the task can't keep the old one.
	PERFORM 1 FROM "repo_settings" ORDER BY "repo" FOR SHARE;
	NEW."project" := "task_project"(NEW."overrides");
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "tasks_project_insert" BEFORE INSERT ON "tasks"
	FOR EACH ROW EXECUTE FUNCTION "tasks_project"();
--> statement-breakpoint
CREATE TRIGGER "tasks_project_update" BEFORE UPDATE OF "overrides" ON "tasks"
	FOR EACH ROW WHEN (OLD."overrides" IS DISTINCT FROM NEW."overrides") EXECUTE FUNCTION "tasks_project"();
--> statement-breakpoint
CREATE FUNCTION "jobs_project"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."project" := NULL;
	SELECT "project_id" INTO NEW."project" FROM "repo_settings" WHERE "repo" = NEW."repo" FOR SHARE;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "jobs_project" BEFORE INSERT OR UPDATE OF "repo" ON "jobs"
	FOR EACH ROW EXECUTE FUNCTION "jobs_project"();
--> statement-breakpoint
-- A task follows its job, so renaming or disabling a repository moves nothing that already ran there.
CREATE FUNCTION "jobs_tasks_project"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "tasks" SET "project" = NEW."project" WHERE "id" = NEW."external_id" AND "project" IS DISTINCT FROM NEW."project";
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "jobs_tasks_project_insert" AFTER INSERT ON "jobs"
	FOR EACH ROW WHEN (NEW."source"::text = 'board') EXECUTE FUNCTION "jobs_tasks_project"();
--> statement-breakpoint
CREATE TRIGGER "jobs_tasks_project_update" AFTER UPDATE ON "jobs"
	FOR EACH ROW WHEN (NEW."source"::text = 'board' AND (OLD."project", OLD."repo") IS DISTINCT FROM (NEW."project", NEW."repo")) EXECUTE FUNCTION "jobs_tasks_project"();
--> statement-breakpoint
CREATE FUNCTION "repo_settings_project"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "jobs" SET "project" = r."project_id" FROM "repo_settings" r WHERE "jobs"."repo" = r."repo" AND "jobs"."project" IS DISTINCT FROM r."project_id";
	UPDATE "jobs" SET "project" = NULL WHERE "project" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "repo_settings" r WHERE r."repo" = "jobs"."repo");
	-- Those with a job were just done with it, but for one edited since its attempt failed.
	UPDATE "tasks" SET "project" = n."project" FROM (
		SELECT t."id", "task_project"(t."overrides") AS "project" FROM "tasks" t
		WHERE NOT EXISTS (SELECT 1 FROM "jobs" j WHERE j."id" = 'board:' || t."id" AND j."project" IS NOT DISTINCT FROM t."project")
	) n WHERE "tasks"."id" = n."id" AND "tasks"."project" IS DISTINCT FROM n."project";
	RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "repo_settings_project" AFTER INSERT OR DELETE OR UPDATE OF "project_id", "display_name", "enabled", "is_default" ON "repo_settings"
	FOR EACH STATEMENT EXECUTE FUNCTION "repo_settings_project"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "jobs_runs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "runs" SET "person" = NEW."person", "created_by" = NEW."created_by", "project" = NEW."project"
		WHERE "job_key" = NEW."key" AND ("person", "created_by", "project") IS DISTINCT FROM (NEW."person", NEW."created_by", NEW."project");
	RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER "jobs_runs_person_update" ON "jobs";--> statement-breakpoint
CREATE TRIGGER "jobs_runs_person_update" AFTER UPDATE ON "jobs"
	FOR EACH ROW WHEN ((OLD."person", OLD."created_by", OLD."project") IS DISTINCT FROM (NEW."person", NEW."created_by", NEW."project")) EXECUTE FUNCTION "jobs_runs_person"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "runs_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."person" := NULL;
	NEW."created_by" := NULL;
	NEW."project" := NULL;
	SELECT "person", "created_by", "project" INTO NEW."person", NEW."created_by", NEW."project" FROM "jobs" WHERE "key" = NEW."job_key";
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "runs_agents_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "agents" SET "person" = NEW."person", "created_by" = NEW."created_by", "project" = NEW."project"
		WHERE "session_id" = NEW."session_id" AND ("person", "created_by", "project") IS DISTINCT FROM (NEW."person", NEW."created_by", NEW."project");
	RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER "runs_agents_person_update" ON "runs";--> statement-breakpoint
CREATE TRIGGER "runs_agents_person_update" AFTER UPDATE ON "runs"
	FOR EACH ROW WHEN ((OLD."person", OLD."created_by", OLD."project") IS DISTINCT FROM (NEW."person", NEW."created_by", NEW."project")) EXECUTE FUNCTION "runs_agents_person"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "agents_person"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW."person" := NULL;
	NEW."created_by" := NULL;
	NEW."project" := NULL;
	SELECT "person", "created_by", "project" INTO NEW."person", NEW."created_by", NEW."project" FROM "runs" WHERE "session_id" = NEW."session_id";
	RETURN NEW;
END $$;
--> statement-breakpoint
-- A team from before projects goes on with one project of every repository, each person in the role they had.
INSERT INTO "projects" ("id", "name", "updated_by") SELECT gen_random_uuid()::text, 'Factory', 'migration 0047'
	WHERE EXISTS (SELECT 1 FROM "members" WHERE "role" <> 'admin');--> statement-breakpoint
UPDATE "repo_settings" SET "project_id" = "projects"."id" FROM "projects";--> statement-breakpoint
INSERT INTO "project_members" ("project_id", "email", "role", "can_merge", "created_at", "updated_at", "updated_by")
	SELECT p."id", m."email", m."role", m."can_merge", m."created_at", m."updated_at", m."updated_by" FROM "members" m, "projects" p WHERE m."role" <> 'admin';--> statement-breakpoint
UPDATE "machines" SET "any_project" = false WHERE "person" IN (SELECT "email" FROM "project_members");--> statement-breakpoint
DELETE FROM "members" WHERE "role" <> 'admin';