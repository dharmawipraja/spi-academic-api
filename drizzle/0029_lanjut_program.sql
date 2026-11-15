-- Lanjut program before or after Lulus: an entry records the one it continued from, and an entry closed as Naik program
-- keeps what it was, for Batalkan lanjut program. Only adds things, but there is no production database yet anyway, so
-- the rule that a migration keeps the previous release working doesn't apply (ARCHITECTURE.md, Database).
-- drizzle migrate runs every pending file in one transaction, and Postgres can't use an enum value in the transaction
-- that adds it: no statement here may mention 'naik_program' beyond adding it.
ALTER TYPE "public"."study_status" ADD VALUE 'naik_program';--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "previous_profile_id" uuid;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "naik_from_status" "study_status";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "naik_from_since" date;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "naik_from_reason" text;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "naik_from_cohort_id" uuid;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_previous_profile_id_student_profiles_id_fk" FOREIGN KEY ("previous_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_naik_from_cohort_id_cohorts_id_fk" FOREIGN KEY ("naik_from_cohort_id") REFERENCES "public"."cohorts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_previous_profile_id_unique" UNIQUE("previous_profile_id");--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_naik_from_status" CHECK ("student_profiles"."naik_from_status" is null or "student_profiles"."naik_from_status" in ('in_house', 'cuti'));
