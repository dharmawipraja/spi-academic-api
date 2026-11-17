-- Drops freely: there is no data to protect (spec §15), and a later task squashes every migration into one baseline.
-- Tempat OJT and pembimbing are read from the latest_magang view, so the profile's mirror of them goes.
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_ojt_partner_id_partners_id_fk";
--> statement-breakpoint
ALTER TABLE "student_profiles" DROP CONSTRAINT "student_profiles_supervisor_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "ojt_partner_id";--> statement-breakpoint
ALTER TABLE "student_profiles" DROP COLUMN "supervisor_id";--> statement-breakpoint
CREATE VIEW "public"."latest_magang" AS (select distinct on ("magang"."student_profile_id") "magang"."id" as magang_id, "magang"."student_profile_id" as student_profile_id,
  "magang"."supervisor_id" as supervisor_id, "magang_places"."partner_id" as partner_id, coalesce("magang_places"."since", "magang"."started_on") as place_since,
  "magang"."started_on" as started_on, "magang"."ended_on" as ended_on, "magang"."ended_as" as ended_as
  from "magang" join "magang_places" on "magang_places"."magang_id" = "magang"."id"
  order by "magang"."student_profile_id", "magang"."created_at" desc, "magang_places"."since" desc nulls last);