ALTER TABLE "machines" ADD COLUMN "uninstall_asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "machines" ADD COLUMN "uninstalled_at" timestamp with time zone;