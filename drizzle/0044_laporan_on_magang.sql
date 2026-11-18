-- The laporan akhir moves onto the magang it finishes (Drive id, name, the WITA day it came in, and whether its upload
-- recorded the Kembali), off the wisuda record. A gelombang's payment deadline is renamed Pendaftaran tutup. Empties the
-- student data first, as 0041 and 0042 do, so no Lulus is left without its laporan: there is no data to protect before
-- the first deploy, and no code for old data.
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, status_periods, graduation_candidates and graduation_results.
TRUNCATE "students" CASCADE;--> statement-breakpoint
DROP VIEW "public"."latest_magang";--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP CONSTRAINT "graduation_candidates_laporan_uploaded_by_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "graduation_rounds" RENAME COLUMN "payment_deadline" TO "registration_closes_on";--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "laporan_drive_id" text;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "laporan_name" text;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "laporan_received_on" date;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "ended_by_laporan" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP COLUMN "laporan_drive_id";--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP COLUMN "laporan_name";--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP COLUMN "laporan_uploaded_at";--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP COLUMN "laporan_uploaded_by_id";--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_laporan_whole" CHECK (("magang"."laporan_drive_id" is null) = ("magang"."laporan_name" is null) and ("magang"."laporan_drive_id" is null) = ("magang"."laporan_received_on" is null));--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_laporan_kembali" CHECK ("magang"."laporan_drive_id" is null or "magang"."ended_as" is not distinct from 'kembali');--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_laporan_after_end" CHECK ("magang"."laporan_received_on" >= "magang"."ended_on");--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_ended_by_laporan" CHECK (not "magang"."ended_by_laporan" or "magang"."laporan_drive_id" is not null);--> statement-breakpoint
CREATE VIEW "public"."latest_magang" AS (select distinct on ("magang"."student_profile_id") "magang"."id" as magang_id, "magang"."student_profile_id" as student_profile_id,
  "magang"."supervisor_id" as supervisor_id, "magang_places"."partner_id" as partner_id, "magang_places"."started_on" as place_since,
  first_value("magang_places"."started_on") over (partition by "magang_places"."magang_id" order by "magang_places"."started_on" asc nulls first) as started_on,
  "magang"."ended_on" as ended_on, "magang"."ended_as" as ended_as,
  "magang"."laporan_drive_id" as laporan_drive_id, "magang"."laporan_name" as laporan_name, "magang"."laporan_received_on" as laporan_received_on
  from "magang" join "magang_places" on "magang_places"."magang_id" = "magang"."id"
  order by "magang"."student_profile_id", "magang"."created_at" desc, "magang_places"."started_on" desc nulls last);