-- rollback-safe: loosens the kelas label rule; the previous release still sends 1-3 character labels, which the new check accepts
ALTER TABLE "cohorts" DROP CONSTRAINT "cohorts_label_format";--> statement-breakpoint
-- A kelas is now named by its label alone, unique across the system (owner, 2026-11-26). Each existing one gets a code from
-- its old name, as kelasCode in src/modules/cohorts/service.ts builds it: FBS D2 2026 A becomes FBS2-26A, FBS D2 2026 NR-A
-- becomes FBS2-26NA. Production had no kelas yet; a 5-letter jurusan code with a 3-character Non-reguler label would be 13
-- characters and fail the check below, so this stops rather than cutting a name short.
UPDATE "cohorts" SET "label" = "jurusan"."code" || substr("cohorts"."level"::text, 2) || '-' || right("cohorts"."intake_year"::text, 2)
  || CASE WHEN "cohorts"."intake_wave" = 'non_reguler' THEN 'N' ELSE '' END || "cohorts"."label"
  FROM "jurusan" WHERE "jurusan"."id" = "cohorts"."jurusan_id";--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_label_key" UNIQUE("label");--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_label_code_format" CHECK (char_length("cohorts"."label") <= 12 and "cohorts"."label" ~ '^[A-Z0-9]([A-Z0-9-]| (?=[A-Z0-9-]))*$');
