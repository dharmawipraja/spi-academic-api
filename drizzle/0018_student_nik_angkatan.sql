ALTER TABLE "student_profiles" ADD COLUMN "nik" text;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "angkatan" integer;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_nik_format" CHECK ("student_profiles"."nik" ~ '^[0-9]{16}$');--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_angkatan_range" CHECK ("student_profiles"."angkatan" between 1 and 999);