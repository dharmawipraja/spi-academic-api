ALTER TABLE "graduation_candidates" ADD COLUMN "training_since" date;--> statement-breakpoint
-- One NIK, one person, the same rule as the NIM in 0023: profiles of the same user may share it, another user's may
-- not. Drizzle has no exclusion constraints, so this one is written by hand. Rows without a NIK never conflict.
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_nik_one_person" EXCLUDE USING gist ("nik" WITH =, "user_id" WITH <>);
