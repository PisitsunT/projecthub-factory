CREATE TABLE "slack_accounts" (
	"email" text PRIMARY KEY NOT NULL,
	"slack_user_id" text NOT NULL,
	"slack_name" text,
	"connected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_accounts_slack_user_id_unique" UNIQUE("slack_user_id"),
	CONSTRAINT "slack_accounts_email_lower_check" CHECK ("slack_accounts"."email" = lower("slack_accounts"."email"))
);
--> statement-breakpoint
CREATE TABLE "slack_codes" (
	"email" text PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "slack_codes_code_hash_unique" UNIQUE("code_hash")
);
--> statement-breakpoint
CREATE TABLE "slack_passes" (
	"id" text PRIMARY KEY NOT NULL,
	"busy_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "slack_messages" ADD COLUMN "person" text;