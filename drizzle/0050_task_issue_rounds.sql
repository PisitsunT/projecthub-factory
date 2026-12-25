ALTER TABLE "tasks" DROP CONSTRAINT "tasks_issue_url_unique";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "issue_round" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_issue_url_round_unique" UNIQUE("issue_url","issue_round");--> statement-breakpoint
-- As in 0049, but only the same round of an issue is filed already: a new round takes its repository's next number.
CREATE OR REPLACE FUNCTION "tasks_key"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	wanted text;
	n integer;
BEGIN
	-- With no repository to name it after. The number is unique over every task, so this never repeats an older key.
	NEW."key" := 'TASK-' || NEW."number";
	-- Filed already, by a double submit or an issue read again: ON CONFLICT drops this row, which must not use up a number.
	IF EXISTS (SELECT 1 FROM "tasks" WHERE "id" = NEW."id" OR ("issue_url" = NEW."issue_url" AND "issue_round" = NEW."issue_round")) THEN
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
