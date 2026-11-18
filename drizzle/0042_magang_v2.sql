-- Magang v2: Mulai is stored once, as the first place's day (magang_places.started_on, which only the first place of an
-- imported magang may leave empty), a magang records whether the import made it, and Selesai becomes Kembali. A status
-- period is tied by the database to its own entry and to its own entry's magang. Empties the student data first, as 0041
-- does, so the new rules never meet old rows: there is no data to protect before the first deploy, and no code for old data.
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, status_periods, graduation_candidates and graduation_results.
TRUNCATE "students" CASCADE;--> statement-breakpoint
DROP VIEW "public"."latest_magang";--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_started_floor";--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_dates_order";--> statement-breakpoint
ALTER TABLE "magang_places" DROP CONSTRAINT "magang_places_since_floor";--> statement-breakpoint
ALTER TABLE "status_periods" DROP CONSTRAINT "status_periods_student_profile_id_student_profiles_id_fk";--> statement-breakpoint
ALTER TABLE "status_periods" DROP CONSTRAINT "status_periods_magang_id_magang_id_fk";--> statement-breakpoint
ALTER TYPE "public"."magang_end" RENAME VALUE 'selesai' TO 'kembali';--> statement-breakpoint
DROP INDEX "magang_places_one_first";--> statement-breakpoint
DROP INDEX "magang_places_one_per_day";--> statement-breakpoint
ALTER TABLE "magang" DROP COLUMN "started_on";--> statement-breakpoint
ALTER TABLE "magang_places" DROP COLUMN "since";--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "from_import" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "magang_places" ADD COLUMN "started_on" date;--> statement-breakpoint
ALTER TABLE "magang_places" ADD CONSTRAINT "magang_places_started_floor" CHECK ("magang_places"."started_on" >= '2000-01-01');--> statement-breakpoint
CREATE UNIQUE INDEX "magang_places_one_per_day" ON "magang_places" USING btree ("magang_id","started_on");--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_id_student" UNIQUE("id","student_id");--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_id_profile" UNIQUE("id","student_profile_id");--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_entry_fk" FOREIGN KEY ("student_profile_id","student_id") REFERENCES "public"."student_profiles"("id","student_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_magang_fk" FOREIGN KEY ("magang_id","student_profile_id") REFERENCES "public"."magang"("id","student_profile_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE VIEW "public"."latest_magang" AS (select distinct on ("magang"."student_profile_id") "magang"."id" as magang_id, "magang"."student_profile_id" as student_profile_id,
  "magang"."supervisor_id" as supervisor_id, "magang_places"."partner_id" as partner_id, "magang_places"."started_on" as place_since,
  first_value("magang_places"."started_on") over (partition by "magang_places"."magang_id" order by "magang_places"."started_on" asc nulls first) as started_on,
  "magang"."ended_on" as ended_on, "magang"."ended_as" as ended_as
  from "magang" join "magang_places" on "magang_places"."magang_id" = "magang"."id"
  order by "magang"."student_profile_id", "magang"."created_at" desc, "magang_places"."started_on" desc nulls last);--> statement-breakpoint
-- The current Lulus period of an entry with a Status alumni is kept whether it would be removed, made not current, or
-- turned into another status in place (0041 watched only the first two)
DROP TRIGGER "status_periods_lulus_kept" ON "status_periods";--> statement-breakpoint
CREATE TRIGGER status_periods_lulus_kept BEFORE DELETE OR UPDATE OF current, status ON status_periods FOR EACH ROW WHEN (OLD.status = 'lulus' AND OLD.current) EXECUTE FUNCTION student_profiles_alumni_needs_lulus();
