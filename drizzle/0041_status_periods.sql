-- Each program entry's status, Sejak and reason become a dated history (status_periods); every "before" column for an
-- undo goes, since an undo now removes the latest period. Empties the student data first (students, student_profiles and
-- everything that hangs off them: kelas memberships, kelas kuliah enrolments, magang, wisuda records and results), so
-- the new rules never meet old rows: there is no data to protect before the first deploy, and no code for old data.
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, graduation_candidates and graduation_results.
TRUNCATE "students" CASCADE;--> statement-breakpoint
CREATE TABLE "status_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"status" "study_status" NOT NULL,
	"started_on" date,
	"reason" text,
	"current" boolean NOT NULL,
	"magang_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_periods_reason_needed" CHECK (("status_periods"."status" in ('cuti', 'keluar')) = ("status_periods"."reason" is not null)),
	CONSTRAINT "status_periods_reason_trimmed" CHECK ("status_periods"."reason" = btrim("status_periods"."reason") and "status_periods"."reason" <> ''),
	CONSTRAINT "status_periods_started_floor" CHECK ("status_periods"."started_on" >= '2000-01-01')
);
--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_status_reason_trimmed";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_alumni_needs_lulus";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_naik_from_status";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_naik_from_cohort_id_cohorts_id_fk";
--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP CONSTRAINT "graduation_candidates_magang_ended_id_magang_id_fk";
--> statement-breakpoint
DROP INDEX "student_profiles_one_studying";--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "public"."students"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_magang_id_magang_id_fk" FOREIGN KEY ("magang_id") REFERENCES "public"."magang"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "status_periods_seq" ON "status_periods" USING btree ("student_profile_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "status_periods_one_current" ON "status_periods" USING btree ("student_profile_id") WHERE "status_periods"."current";--> statement-breakpoint
CREATE UNIQUE INDEX "status_periods_one_studying" ON "status_periods" USING btree ("student_id") WHERE "status_periods"."current" and "status_periods"."status" in ('in_house', 'training', 'cuti');--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "study_status";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "status_since";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "status_reason";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "naik_from_status";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "naik_from_since";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "naik_from_reason";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "naik_from_cohort_id";--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP COLUMN "status_since_before";--> statement-breakpoint
ALTER TABLE "graduation_candidates" DROP COLUMN "magang_ended_id";--> statement-breakpoint
ALTER TABLE "magang" DROP COLUMN "since_before";--> statement-breakpoint
CREATE VIEW "public"."current_periods" AS (select "status_periods"."student_profile_id" as student_profile_id, "status_periods"."status" as status, "status_periods"."started_on" as since,
  "status_periods"."reason" as reason, "status_periods"."seq" as seq from "status_periods" where "status_periods"."current");
--> statement-breakpoint
-- A Status alumni belongs to a Lulus entry. The rule reads status_periods, so a check can't hold it: this refuses a
-- Status alumni on an entry whose current period isn't Lulus, and taking away the current Lulus period of one that has it.
CREATE FUNCTION student_profiles_alumni_needs_lulus() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'student_profiles' THEN
    IF NEW.alumni_status IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM status_periods WHERE student_profile_id = NEW.id AND current AND status = 'lulus'
    ) THEN
      RAISE EXCEPTION 'Status alumni hanya untuk mahasiswa Lulus' USING ERRCODE = 'check_violation', CONSTRAINT = 'student_profiles_alumni_needs_lulus';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM student_profiles WHERE id = OLD.student_profile_id AND alumni_status IS NOT NULL) THEN
    RAISE EXCEPTION 'Status alumni hanya untuk mahasiswa Lulus' USING ERRCODE = 'check_violation', CONSTRAINT = 'student_profiles_alumni_needs_lulus';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
-- Before, so it answers ahead of the alumni checks on the same row, as the check it replaces did
CREATE TRIGGER student_profiles_alumni_needs_lulus BEFORE INSERT OR UPDATE OF alumni_status ON student_profiles FOR EACH ROW EXECUTE FUNCTION student_profiles_alumni_needs_lulus();--> statement-breakpoint
CREATE TRIGGER status_periods_lulus_kept BEFORE DELETE OR UPDATE OF current ON status_periods FOR EACH ROW WHEN (OLD.status = 'lulus' AND OLD.current) EXECUTE FUNCTION student_profiles_alumni_needs_lulus();
