CREATE TYPE "public"."alumni_status" AS ENUM('alumni', 'landbase', 'on_board');--> statement-breakpoint
CREATE TYPE "public"."study_status" AS ENUM('in_house', 'training', 'cuti', 'keluar', 'lulus');--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "study_status" "study_status" DEFAULT 'in_house' NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "status_since" date;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "alumni_status" "alumni_status";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "alumni_since" date;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "workplace" text;--> statement-breakpoint
UPDATE "student_profiles" SET "study_status" = (CASE WHEN "status" IN ('on_board', 'landbase', 'alumni') THEN 'lulus' ELSE "status"::text END)::"study_status";--> statement-breakpoint
UPDATE "student_profiles" SET "alumni_status" = "status"::text::"alumni_status" WHERE "status" IN ('on_board', 'landbase', 'alumni');--> statement-breakpoint
UPDATE "student_profiles" p SET "study_status" = 'lulus', "status_since" = (c."laporan_uploaded_at" AT TIME ZONE 'Asia/Makassar')::date FROM "graduation_candidates" c WHERE c."student_profile_id" = p."id";--> statement-breakpoint
CREATE UNIQUE INDEX "student_profiles_one_studying" ON "student_profiles" USING btree ("user_id") WHERE "student_profiles"."study_status" in ('in_house', 'training', 'cuti');--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_alumni_needs_lulus" CHECK ("student_profiles"."alumni_status" is null or "student_profiles"."study_status" = 'lulus');--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_alumni_since_fits" CHECK ("student_profiles"."alumni_since" is null or "student_profiles"."alumni_status" is not null);--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_workplace_fits" CHECK ("student_profiles"."workplace" is null or ("student_profiles"."alumni_status" is not null and "student_profiles"."alumni_status" in ('landbase', 'on_board') and "student_profiles"."workplace" = btrim("student_profiles"."workplace") and "student_profiles"."workplace" <> ''));--> statement-breakpoint
-- Until the old "status" column is dropped in a later release, it follows the new columns, so the release before
-- this one still shows the right status after a rollback. Only writes that touch the new columns are mirrored:
-- that release's own writes to "status" are left alone.
CREATE FUNCTION student_profiles_mirror_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.status = 'in_house')
     OR (TG_OP = 'UPDATE' AND (NEW.study_status IS DISTINCT FROM OLD.study_status OR NEW.alumni_status IS DISTINCT FROM OLD.alumni_status)) THEN
    NEW.status := (CASE WHEN NEW.study_status = 'lulus' THEN coalesce(NEW.alumni_status::text, 'alumni') ELSE NEW.study_status::text END)::student_status;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER student_profiles_mirror_status BEFORE INSERT OR UPDATE ON student_profiles FOR EACH ROW EXECUTE FUNCTION student_profiles_mirror_status();
