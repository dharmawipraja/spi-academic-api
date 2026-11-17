-- Reshapes data: no production yet (ARCHITECTURE.md §6). The laporan akhir now ends a Training student's ongoing magang
-- as Selesai, or comes after Selesai magang; Batalkan lulus reopens the magang it ended, or returns the student to In house.
ALTER TABLE "graduation_candidates" RENAME COLUMN "training_since" TO "status_since_before";--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD COLUMN "magang_ended_id" uuid;--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_magang_ended_id_magang_id_fk" FOREIGN KEY ("magang_ended_id") REFERENCES "public"."magang"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- A Lulus profile whose magang a laporan left ongoing (uploads between 0035 and this one): it ends as Selesai on the
-- Lulus day, as an upload does now, or on its current place's start when that is later (odd dev rows)
UPDATE "magang" m SET "ended_as" = 'selesai', "updated_at" = now(),
	"ended_on" = GREATEST(p."status_since", m."started_on", (SELECT max(pl."since") FROM "magang_places" pl WHERE pl."magang_id" = m."id"))
FROM "student_profiles" p
WHERE p."id" = m."student_profile_id" AND p."study_status" = 'lulus' AND m."ended_as" IS NULL;--> statement-breakpoint
-- Each Lulus candidate whose latest magang is Selesai (0035's backfill, or the line above): the laporan ended it
UPDATE "graduation_candidates" c SET "magang_ended_id" = m."id"
FROM "student_profiles" p
CROSS JOIN LATERAL (SELECT g."id", g."ended_as" FROM "magang" g WHERE g."student_profile_id" = p."id" ORDER BY g."created_at" DESC LIMIT 1) m
WHERE p."id" = c."student_profile_id" AND p."study_status" = 'lulus' AND m."ended_as" = 'selesai';
