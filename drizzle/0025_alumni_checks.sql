-- Production starts empty (owner, 2026-11-12), so every Status alumni there comes from the API, which always gives it a
-- day and, for Landbase and Onboard, a workplace. The two checks below make the database hold that too.
-- Rows that migration 0022 turned into a Status alumni have neither: the release before kept no day and no workplace.
-- They only exist in databases seeded before 0022 (development). They get the day they became Lulus when it is known,
-- else the day of this migration, and "Belum diisi" as the workplace, so the checks can be added. Both statements touch
-- nothing on a database without such rows.
UPDATE "student_profiles" SET "alumni_since" = coalesce("status_since", (now() AT TIME ZONE 'Asia/Makassar')::date) WHERE "alumni_status" IS NOT NULL AND "alumni_since" IS NULL;--> statement-breakpoint
UPDATE "student_profiles" SET "workplace" = 'Belum diisi' WHERE "alumni_status" IN ('landbase', 'on_board') AND "workplace" IS NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_alumni_since_needed" CHECK ("student_profiles"."alumni_status" is null or "student_profiles"."alumni_since" is not null);--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_workplace_needed" CHECK ("student_profiles"."alumni_status" is null or "student_profiles"."alumni_status" = 'alumni' or "student_profiles"."workplace" is not null);
