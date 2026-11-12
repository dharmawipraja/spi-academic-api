-- One NIM, one person. A student who continues to another program keeps the NIM on a second profile, so the NIM is no
-- longer unique by itself: profiles of the same user may share it, another user's may not. Drizzle has no exclusion
-- constraints, so this one is written by hand. btree_gist ships with Postgres and is a trusted extension.
CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_nim_one_person" EXCLUDE USING gist ("nim" WITH =, "user_id" WITH <>);--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_nim_unique";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "status_reason" text;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_status_reason_trimmed" CHECK ("student_profiles"."status_reason" = btrim("student_profiles"."status_reason") and "student_profiles"."status_reason" <> '');
