ALTER TABLE "tasks" ADD COLUMN "issue_url" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_issue_url_unique" UNIQUE("issue_url");