CREATE TABLE "cohorts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurusan_id" uuid NOT NULL,
	"level" "level" NOT NULL,
	"intake_year" integer NOT NULL,
	"label" text NOT NULL,
	"current_semester" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cohorts_jurusan_level_year_label_key" UNIQUE("jurusan_id","level","intake_year","label"),
	CONSTRAINT "cohorts_intake_year_range" CHECK ("cohorts"."intake_year" between 2000 and 2100),
	CONSTRAINT "cohorts_label_format" CHECK ("cohorts"."label" ~ '^[A-Z0-9]{1,3}$'),
	CONSTRAINT "cohorts_semester_min" CHECK ("cohorts"."current_semester" >= 1)
);
--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_jurusan_id_jurusan_id_fk" FOREIGN KEY ("jurusan_id") REFERENCES "public"."jurusan"("id") ON DELETE restrict ON UPDATE no action;