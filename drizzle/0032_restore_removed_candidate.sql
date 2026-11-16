-- Batalkan keluar wisuda puts a student back in the round they were taken out of (the owner, 2026-11-16). Students
-- already Keluar wisuda before this release have no round recorded and are placed as a new upload would be.
ALTER TABLE "graduation_candidates" ADD COLUMN "removed_from_round_id" uuid;--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_removed_from_round_id_graduation_rounds_id_fk" FOREIGN KEY ("removed_from_round_id") REFERENCES "public"."graduation_rounds"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_removed_from" CHECK ("graduation_candidates"."removed_from_round_id" is null or "graduation_candidates"."status" = 'dikeluarkan');