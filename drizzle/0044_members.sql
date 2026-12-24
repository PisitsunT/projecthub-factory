CREATE TABLE "members" (
	"email" text PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"can_merge" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "members_email_lower_check" CHECK ("members"."email" = lower("members"."email")),
	CONSTRAINT "members_viewer_merge_check" CHECK ("members"."role" = 'member' or not "members"."can_merge")
);
