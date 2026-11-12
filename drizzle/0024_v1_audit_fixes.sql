-- Rows that migration 0022 made Lulus kept their old "status" (in_house, training or cuti), because the mirror trigger
-- only follows later changes. The old one-current-profile index then still counted them as current and refused a
-- second profile for the same person (Lanjut program). Idempotent: it only touches rows still in that state.
UPDATE "student_profiles" SET "status" = coalesce("alumni_status"::text, 'alumni')::"student_status" WHERE "study_status" = 'lulus' AND "status" IN ('in_house', 'training', 'cuti');--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_wisuda_paid" CHECK ("graduation_candidates"."status" not in ('wisuda', 'sudah_diwisuda') or "graduation_candidates"."fee_paid_at" is not null);
