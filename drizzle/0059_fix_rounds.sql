ALTER TABLE "jobs" ADD COLUMN "fix_rounds" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "repo_settings" ADD COLUMN "fix_rounds" integer DEFAULT 0 NOT NULL;