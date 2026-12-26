CREATE TABLE "machine_requests" (
	"code" text PRIMARY KEY NOT NULL,
	"machine_id" text NOT NULL,
	"name" text NOT NULL,
	"system" text NOT NULL,
	"key_hash" text NOT NULL,
	"report_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
