ALTER TABLE "class_offerings" ADD COLUMN "weight_kehadiran" integer;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD COLUMN "weight_tugas" integer;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD COLUMN "weight_sikap" integer;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD COLUMN "weight_praktik" integer;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD COLUMN "weight_ujian" integer;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "score_kehadiran" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "score_tugas" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "score_sikap" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "score_praktik" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "score_ujian" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "scored_by_id" uuid;--> statement-breakpoint
ALTER TABLE "enrollments" ADD COLUMN "scored_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_scored_by_id_users_id_fk" FOREIGN KEY ("scored_by_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD CONSTRAINT "class_offerings_weights_range" CHECK ("class_offerings"."weight_kehadiran" between 0 and 100 and "class_offerings"."weight_tugas" between 0 and 100 and "class_offerings"."weight_sikap" between 0 and 100 and "class_offerings"."weight_praktik" between 0 and 100 and "class_offerings"."weight_ujian" between 0 and 100);--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_scores_range" CHECK ("enrollments"."score_kehadiran" between 0 and 100 and "enrollments"."score_tugas" between 0 and 100 and "enrollments"."score_sikap" between 0 and 100 and "enrollments"."score_praktik" between 0 and 100 and "enrollments"."score_ujian" between 0 and 100);--> statement-breakpoint
-- Hand-written: the class keeps the course's weights it was made with. A trigger fills any weight an insert leaves out (the
-- previous release's included), like sks, and the backfill gives the classes that exist the course's current weights.
UPDATE "class_offerings" o SET "weight_kehadiran" = c."weight_kehadiran", "weight_tugas" = c."weight_tugas", "weight_sikap" = c."weight_sikap", "weight_praktik" = c."weight_praktik", "weight_ujian" = c."weight_ujian" FROM "courses" c WHERE c."id" = o."course_id" AND o."weight_kehadiran" IS NULL;--> statement-breakpoint
CREATE FUNCTION class_offerings_fill_weights() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT coalesce(NEW.weight_kehadiran, c.weight_kehadiran), coalesce(NEW.weight_tugas, c.weight_tugas), coalesce(NEW.weight_sikap, c.weight_sikap),
    coalesce(NEW.weight_praktik, c.weight_praktik), coalesce(NEW.weight_ujian, c.weight_ujian)
    INTO NEW.weight_kehadiran, NEW.weight_tugas, NEW.weight_sikap, NEW.weight_praktik, NEW.weight_ujian FROM courses c WHERE c.id = NEW.course_id;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER class_offerings_fill_weights BEFORE INSERT ON class_offerings FOR EACH ROW EXECUTE FUNCTION class_offerings_fill_weights();
