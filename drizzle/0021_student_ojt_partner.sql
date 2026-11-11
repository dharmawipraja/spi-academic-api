ALTER TABLE "student_profiles" ADD COLUMN "ojt_partner_id" uuid;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_ojt_partner_id_partners_id_fk" FOREIGN KEY ("ojt_partner_id") REFERENCES "public"."partners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- A tempat OJT typed as free text moves to the partner of that name, whatever the casing; the oldest one when several share it.
-- A place that is no partner's name stays behind in ojt_place and has to be picked again.
UPDATE "student_profiles" s SET "ojt_partner_id" = (
	SELECT p."id" FROM "partners" p WHERE lower(btrim(p."name")) = lower(s."ojt_place") ORDER BY p."created_at", p."id" LIMIT 1
) WHERE s."ojt_place" IS NOT NULL;