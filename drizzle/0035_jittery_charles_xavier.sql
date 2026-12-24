-- The old single nilai, empty since the three dosen grade each exam (exam_grades). A drop can't be undone, so any value left
-- in them stops the migration, and all pending ones roll back with it (deploy/README.md, nilai by three dosen)
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "magang" WHERE num_nonnulls("magang_score", "magang_scored_by_id", "magang_scored_at", "examiner_id", "tugas_akhir_score", "tugas_akhir_scored_by_id", "tugas_akhir_scored_at") > 0)
    OR EXISTS (SELECT 1 FROM "tugas_akhir" WHERE num_nonnulls("examiner_id", "score", "scored_by_id", "scored_at") > 0)
  THEN RAISE EXCEPTION 'magang or tugas_akhir still holds an old single nilai: nothing was dropped';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_scores_range";--> statement-breakpoint
ALTER TABLE "tugas_akhir" DROP CONSTRAINT "tugas_akhir_score_range";--> statement-breakpoint
ALTER TABLE "tugas_akhir" DROP CONSTRAINT "tugas_akhir_score_needs_document";--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_magang_scored_by_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_examiner_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "magang" DROP CONSTRAINT "magang_tugas_akhir_scored_by_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "tugas_akhir" DROP CONSTRAINT "tugas_akhir_examiner_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "tugas_akhir" DROP CONSTRAINT "tugas_akhir_scored_by_id_users_id_fk";
--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "magang_score";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "magang_scored_by_id";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "magang_scored_at";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "examiner_id";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "tugas_akhir_score";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "tugas_akhir_scored_by_id";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "magang" DROP COLUMN "tugas_akhir_scored_at";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "tugas_akhir" DROP COLUMN "examiner_id";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "tugas_akhir" DROP COLUMN "score";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "tugas_akhir" DROP COLUMN "scored_by_id";--> statement-breakpoint
-- rollback-safe: v1.6.8 took it out of schema.ts and never names it; the two releases before this one (v1.6.8, v1.6.9) work without it
ALTER TABLE "tugas_akhir" DROP COLUMN "scored_at";
