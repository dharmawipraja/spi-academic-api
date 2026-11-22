CREATE TYPE "public"."intake_wave" AS ENUM('reguler', 'non_reguler');--> statement-breakpoint
ALTER TABLE "cohorts" DROP CONSTRAINT "cohorts_jurusan_level_year_label_key";--> statement-breakpoint
ALTER TABLE "cohorts" ADD COLUMN "intake_wave" "intake_wave" DEFAULT 'reguler' NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "intake_wave" "intake_wave" DEFAULT 'reguler' NOT NULL;--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_jurusan_level_year_wave_label_key" UNIQUE("jurusan_id","level","intake_year","intake_wave","label");