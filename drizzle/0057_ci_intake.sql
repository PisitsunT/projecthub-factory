ALTER TYPE "public"."intent_kind" ADD VALUE 'main_ci_failed' BEFORE 'slack_test';--> statement-breakpoint
ALTER TABLE "repo_settings" ADD COLUMN "ci_intake" text DEFAULT 'off' NOT NULL;