-- Reshapes data: no production yet (ARCHITECTURE.md §6). The placement columns on student_profiles stop being the
-- source: each magang gets a row here, and the columns become a mirror of the latest one (spec 2026-11-17 §12).
CREATE TYPE "public"."magang_end" AS ENUM('selesai', 'berhenti');--> statement-breakpoint
CREATE TABLE "magang" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"supervisor_id" uuid NOT NULL,
	"started_on" date,
	"ended_on" date,
	"ended_as" "magang_end",
	"since_before" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "magang_end_pair" CHECK (("magang"."ended_on" is null) = ("magang"."ended_as" is null)),
	CONSTRAINT "magang_dates_order" CHECK ("magang"."started_on" is null or "magang"."ended_on" is null or "magang"."ended_on" >= "magang"."started_on")
);
--> statement-breakpoint
CREATE TABLE "magang_places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"magang_id" uuid NOT NULL,
	"partner_id" uuid NOT NULL,
	"since" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_supervisor_id_users_id_fk" FOREIGN KEY ("supervisor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang_places" ADD CONSTRAINT "magang_places_magang_id_magang_id_fk" FOREIGN KEY ("magang_id") REFERENCES "public"."magang"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang_places" ADD CONSTRAINT "magang_places_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "magang_one_ongoing" ON "magang" USING btree ("student_profile_id") WHERE "magang"."ended_as" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "magang_places_one_first" ON "magang_places" USING btree ("magang_id") WHERE "magang_places"."since" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "magang_places_one_per_day" ON "magang_places" USING btree ("magang_id","since");--> statement-breakpoint
-- Each Training profile: an ongoing magang from its Tempat OJT, pembimbing and Training sejak
WITH made AS (
	INSERT INTO "magang" ("student_profile_id", "supervisor_id", "started_on")
	SELECT "id", "supervisor_id", "status_since" FROM "student_profiles"
	WHERE "study_status" = 'training' AND "ojt_partner_id" IS NOT NULL AND "supervisor_id" IS NOT NULL
	RETURNING "id", "student_profile_id"
)
INSERT INTO "magang_places" ("magang_id", "partner_id")
SELECT made."id", p."ojt_partner_id" FROM made JOIN "student_profiles" p ON p."id" = made."student_profile_id";--> statement-breakpoint
-- Each Lulus profile with both: a selesai magang ending on the laporan's WITA day, from the kept Training day when it
-- isn't later than that (odd dev rows)
WITH made AS (
	INSERT INTO "magang" ("student_profile_id", "supervisor_id", "started_on", "ended_on", "ended_as")
	SELECT p."id", p."supervisor_id",
		CASE WHEN c."training_since" <= (c."laporan_uploaded_at" AT TIME ZONE 'Asia/Makassar')::date THEN c."training_since" END,
		(c."laporan_uploaded_at" AT TIME ZONE 'Asia/Makassar')::date, 'selesai'
	FROM "student_profiles" p JOIN "graduation_candidates" c ON c."student_profile_id" = p."id"
	WHERE p."study_status" = 'lulus' AND p."ojt_partner_id" IS NOT NULL AND p."supervisor_id" IS NOT NULL
	RETURNING "id", "student_profile_id"
)
INSERT INTO "magang_places" ("magang_id", "partner_id")
SELECT made."id", p."ojt_partner_id" FROM made JOIN "student_profiles" p ON p."id" = made."student_profile_id";--> statement-breakpoint
-- Every other profile loses both: only dev data has them. updated_at stays, as for any mirror write.
UPDATE "student_profiles" SET "ojt_partner_id" = NULL, "supervisor_id" = NULL
WHERE ("ojt_partner_id" IS NOT NULL OR "supervisor_id" IS NOT NULL)
	AND NOT EXISTS (SELECT 1 FROM "magang" m WHERE m."student_profile_id" = "student_profiles"."id");
