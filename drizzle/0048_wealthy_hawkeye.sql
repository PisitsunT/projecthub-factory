CREATE TABLE "machine_keys" (
	"machine_id" text PRIMARY KEY NOT NULL,
	"key_hash" text NOT NULL,
	"report_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	CONSTRAINT "machine_keys_key_hash_unique" UNIQUE("key_hash"),
	CONSTRAINT "machine_keys_report_hash_unique" UNIQUE("report_hash")
);
--> statement-breakpoint
ALTER TABLE "machine_keys" ADD CONSTRAINT "machine_keys_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE cascade ON UPDATE no action;