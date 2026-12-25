CREATE TABLE "task_counters" (
	"prefix" text PRIMARY KEY NOT NULL,
	"last" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repo_settings" ADD COLUMN "task_prefix" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "key" text DEFAULT '' NOT NULL;--> statement-breakpoint
-- Tasks from before keep the key their branches, pull requests and links carry.
UPDATE "tasks" SET "key" = 'TASK-' || "number";--> statement-breakpoint
-- The repository's initials, or the start of a one-word name, with a number while something else has them.
CREATE FUNCTION "free_task_prefix"("full_name" text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
	name text := regexp_replace(upper(substr("full_name", strpos("full_name", '/') + 1)), '^[^A-Z]+', '');
	base text;
	candidate text;
	n integer := 1;
BEGIN
	SELECT string_agg(left(word, 1), '' ORDER BY nth) INTO base FROM regexp_split_to_table(name, '[^A-Z0-9]+') WITH ORDINALITY AS w(word, nth);
	IF length(base) < 2 THEN
		base := left(regexp_replace(name, '[^A-Z0-9]', '', 'g'), 4);
	END IF;
	base := coalesce(nullif(left(base, 6), ''), 'REPO');
	candidate := base;
	WHILE candidate IN ('TASK', 'GH', 'FAC')
		OR EXISTS (SELECT 1 FROM "repo_settings" WHERE "task_prefix" = candidate)
		OR EXISTS (SELECT 1 FROM "jobs" WHERE "source" <> 'board' AND "key" LIKE candidate || '-%') LOOP
		n := n + 1;
		candidate := base || n;
	END LOOP;
	RETURN candidate;
END $$;
--> statement-breakpoint
DO $$
DECLARE
	r record;
BEGIN
	FOR r IN SELECT "repo" FROM "repo_settings" ORDER BY "repo" LOOP
		UPDATE "repo_settings" SET "task_prefix" = "free_task_prefix"(r."repo") WHERE "repo" = r."repo";
	END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "repo_settings" ADD CONSTRAINT "repo_settings_task_prefix_unique" UNIQUE("task_prefix");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_key_unique" UNIQUE("key");--> statement-breakpoint
ALTER TABLE "repo_settings" ADD CONSTRAINT "repo_settings_task_prefix_check" CHECK ("repo_settings"."task_prefix" ~ '^[A-Z][A-Z0-9]{0,9}$' and "repo_settings"."task_prefix" not in ('TASK', 'GH', 'FAC'));--> statement-breakpoint
CREATE FUNCTION "repo_settings_task_prefix"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	-- Two repositories added at once would otherwise pick the same one.
	PERFORM pg_advisory_xact_lock(hashtext('repo_settings.task_prefix'));
	NEW."task_prefix" := "free_task_prefix"(NEW."repo");
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "repo_settings_task_prefix_insert" BEFORE INSERT ON "repo_settings"
	FOR EACH ROW WHEN (NEW."task_prefix" = '') EXECUTE FUNCTION "repo_settings_task_prefix"();
--> statement-breakpoint
-- The repository a task asks for: taskRepo in lib/tasks.ts, over labelMatches in lib/repo-name.ts. Null only with no default.
CREATE FUNCTION "task_repo"("asked" jsonb) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
	wanted text;
	hits integer;
	hit_enabled boolean;
	hit_repo text;
BEGIN
	IF jsonb_typeof("asked"->'repository') = 'array' AND jsonb_array_length("asked"->'repository') = 1 THEN
		wanted := lower("asked"->'repository'->>0);
		SELECT count(*), bool_and(m."enabled"), max(m."repo") INTO hits, hit_enabled, hit_repo FROM (
			SELECT r."enabled", r."repo", r.nth, min(r.nth) OVER () AS first FROM (
				SELECT "enabled", "repo", CASE
					WHEN lower(coalesce("display_name", substr("repo", strpos("repo", '/') + 1))) = wanted THEN 1
					WHEN lower(substr("repo", strpos("repo", '/') + 1)) = wanted THEN 2
					WHEN lower("repo") = wanted THEN 3
				END AS nth FROM "repo_settings"
			) r WHERE r.nth IS NOT NULL
		) m WHERE m.nth = m.first;
		IF hits = 1 AND hit_enabled THEN
			RETURN hit_repo;
		END IF;
	END IF;
	RETURN (SELECT "repo" FROM "repo_settings" WHERE "is_default");
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "task_project"("asked" jsonb) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
	RETURN (SELECT "project_id" FROM "repo_settings" WHERE "repo" = "task_repo"("asked"));
END $$;
--> statement-breakpoint
CREATE FUNCTION "tasks_key"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	wanted text;
	n integer;
BEGIN
	-- With no repository to name it after. The number is unique over every task, so this never repeats an older key.
	NEW."key" := 'TASK-' || NEW."number";
	-- Filed already, by a double submit or an issue read again: ON CONFLICT drops this row, which must not use up a number.
	IF EXISTS (SELECT 1 FROM "tasks" WHERE "id" = NEW."id" OR "issue_url" = NEW."issue_url") THEN
		RETURN NEW;
	END IF;
	SELECT "task_prefix" INTO wanted FROM "repo_settings" WHERE "repo" = "task_repo"(NEW."overrides");
	IF wanted IS NOT NULL THEN
		INSERT INTO "task_counters" AS c ("prefix", "last") VALUES (wanted, 1)
			ON CONFLICT ("prefix") DO UPDATE SET "last" = c."last" + 1 RETURNING c."last" INTO n;
		NEW."key" := wanted || '-' || n;
	END IF;
	RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "tasks_key_insert" BEFORE INSERT ON "tasks"
	FOR EACH ROW EXECUTE FUNCTION "tasks_key"();
