CREATE TYPE "public"."enrollment_left" AS ENUM('status', 'moved', 'removed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."enrollment_source" AS ENUM('generated', 'kelas', 'manual');--> statement-breakpoint
ALTER TABLE "terms" ADD COLUMN "starts_on" date;--> statement-breakpoint
ALTER TABLE "terms" ADD COLUMN "ends_on" date;--> statement-breakpoint
ALTER TABLE "terms" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD COLUMN "sks" integer;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "term_id" uuid;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "course_id" uuid;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "source" "enrollment_source" DEFAULT 'generated' NOT NULL;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "left_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "left_reason" "enrollment_left";--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_term_id_terms_id_fk" FOREIGN KEY ("term_id") REFERENCES "public"."terms"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Hand-written below until the next marker: backfills, the triggers that fill the copies for any insert (the previous
-- release's included), the closed mark for terms already left behind, and one semester per kelas per term.
UPDATE "enrollments" e SET "term_id" = o."term_id", "course_id" = o."course_id" FROM "class_offerings" o WHERE o."id" = e."offering_id";--> statement-breakpoint
UPDATE "enrollments" e SET "source" = 'manual' WHERE EXISTS (SELECT 1 FROM "audit_logs" a WHERE a."action" = 'enrollment.created' AND a."entity_id" = e."id"::text);--> statement-breakpoint
UPDATE "class_offerings" o SET "sks" = c."sks" FROM "courses" c WHERE c."id" = o."course_id";--> statement-breakpoint
UPDATE "terms" SET "starts_on" = CASE WHEN "kind" = 'ganjil' THEN make_date("academic_year", 8, 1) ELSE make_date("academic_year" + 1, 2, 1) END,
  "ends_on" = CASE WHEN "kind" = 'ganjil' THEN make_date("academic_year" + 1, 1, 31) ELSE make_date("academic_year" + 1, 7, 31) END;--> statement-breakpoint
UPDATE "terms" t SET "closed_at" = now() WHERE EXISTS (SELECT 1 FROM "terms" a WHERE a."is_active"
  AND a."academic_year" * 2 + (a."kind" = 'genap')::int > t."academic_year" * 2 + (t."kind" = 'genap')::int);--> statement-breakpoint
CREATE FUNCTION enrollments_fill_class() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT o.term_id, o.course_id INTO NEW.term_id, NEW.course_id FROM class_offerings o WHERE o.id = NEW.offering_id;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER enrollments_fill_class BEFORE INSERT OR UPDATE OF offering_id ON enrollments FOR EACH ROW EXECUTE FUNCTION enrollments_fill_class();--> statement-breakpoint
CREATE FUNCTION class_offerings_fill_sks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.sks IS NULL THEN SELECT c.sks INTO NEW.sks FROM courses c WHERE c.id = NEW.course_id; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER class_offerings_fill_sks BEFORE INSERT ON class_offerings FOR EACH ROW EXECUTE FUNCTION class_offerings_fill_sks();--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD CONSTRAINT "class_offerings_one_semester_per_kelas" EXCLUDE USING gist ("cohort_id" WITH =, "term_id" WITH =, "semester" WITH <>);--> statement-breakpoint
-- End of the hand-written part
CREATE INDEX "enrollments_offering_idx" ON "enrollments" USING btree ("offering_id");--> statement-breakpoint
CREATE UNIQUE INDEX "enrollments_one_course_per_term" ON "enrollments" USING btree ("student_profile_id","term_id","course_id") WHERE "enrollments"."left_reason" is null or "enrollments"."left_reason" = 'status';--> statement-breakpoint
ALTER TABLE "terms" ADD CONSTRAINT "terms_dates_order" CHECK ("terms"."ends_on" > "terms"."starts_on");--> statement-breakpoint
ALTER TABLE "class_offerings" ADD CONSTRAINT "class_offerings_sks_range" CHECK ("class_offerings"."sks" between 1 and 20);--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_left_with_reason" CHECK (("enrollments"."left_at" is null) = ("enrollments"."left_reason" is null));