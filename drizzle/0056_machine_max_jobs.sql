ALTER TABLE "machines" ADD COLUMN "max_jobs" integer;--> statement-breakpoint
ALTER TABLE "machines" ADD CONSTRAINT "machines_max_jobs_check" CHECK ("machines"."max_jobs" between 1 and 20);