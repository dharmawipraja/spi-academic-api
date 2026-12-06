-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "exam_grades" DROP CONSTRAINT "exam_grades_scores_range";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "magang" DROP CONSTRAINT "magang_weights";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "tugas_akhir" DROP CONSTRAINT "tugas_akhir_weights";--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_format" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_bimbingan" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_ketepatan" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_pendahuluan" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_teori" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_pembahasan" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_presentasi" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD COLUMN "score_materi" numeric(5, 2);--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_format" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_bimbingan" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_ketepatan" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_pendahuluan" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_teori" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_pembahasan" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_presentasi" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_materi" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_format" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_bimbingan" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_ketepatan" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_pendahuluan" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_teori" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_pembahasan" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_presentasi" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_materi" integer;--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "exam_grades" DROP COLUMN "score_kehadiran";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "exam_grades" DROP COLUMN "score_tugas";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "exam_grades" DROP COLUMN "score_sikap";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "exam_grades" DROP COLUMN "score_praktik";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "exam_grades" DROP COLUMN "score_ujian";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "magang" DROP COLUMN "weight_kehadiran";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "magang" DROP COLUMN "weight_tugas";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "magang" DROP COLUMN "weight_sikap";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "magang" DROP COLUMN "weight_praktik";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "magang" DROP COLUMN "weight_ujian";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "tugas_akhir" DROP COLUMN "weight_kehadiran";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "tugas_akhir" DROP COLUMN "weight_tugas";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "tugas_akhir" DROP COLUMN "weight_sikap";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "tugas_akhir" DROP COLUMN "weight_praktik";--> statement-breakpoint
-- rollback-safe: added in 0021, which ships in this same release; no release ever read it
ALTER TABLE "tugas_akhir" DROP COLUMN "weight_ujian";--> statement-breakpoint
ALTER TABLE "exam_grades" ADD CONSTRAINT "exam_grades_role_aspects" CHECK (case when "exam_grades"."role" = 'pembimbing' then "exam_grades"."score_pendahuluan" is null and "exam_grades"."score_teori" is null and "exam_grades"."score_pembahasan" is null and "exam_grades"."score_presentasi" is null and "exam_grades"."score_materi" is null else "exam_grades"."score_format" is null and "exam_grades"."score_bimbingan" is null and "exam_grades"."score_ketepatan" is null end);--> statement-breakpoint
ALTER TABLE "exam_grades" ADD CONSTRAINT "exam_grades_scores_range" CHECK ("exam_grades"."score_format" between 0 and 100 and "exam_grades"."score_bimbingan" between 0 and 100 and "exam_grades"."score_ketepatan" between 0 and 100 and "exam_grades"."score_pendahuluan" between 0 and 100 and "exam_grades"."score_teori" between 0 and 100 and "exam_grades"."score_pembahasan" between 0 and 100 and "exam_grades"."score_presentasi" between 0 and 100 and "exam_grades"."score_materi" between 0 and 100);--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_weights" CHECK (("magang"."weight_format" is null and "magang"."weight_bimbingan" is null and "magang"."weight_ketepatan" is null and "magang"."weight_pendahuluan" is null and "magang"."weight_teori" is null and "magang"."weight_pembahasan" is null and "magang"."weight_presentasi" is null and "magang"."weight_materi" is null)
    or ("magang"."weight_format" is not null and "magang"."weight_format" between 0 and 100 and "magang"."weight_bimbingan" is not null and "magang"."weight_bimbingan" between 0 and 100 and "magang"."weight_ketepatan" is not null and "magang"."weight_ketepatan" between 0 and 100 and "magang"."weight_pendahuluan" is not null and "magang"."weight_pendahuluan" between 0 and 100 and "magang"."weight_teori" is not null and "magang"."weight_teori" between 0 and 100 and "magang"."weight_pembahasan" is not null and "magang"."weight_pembahasan" between 0 and 100 and "magang"."weight_presentasi" is not null and "magang"."weight_presentasi" between 0 and 100 and "magang"."weight_materi" is not null and "magang"."weight_materi" between 0 and 100
      and "magang"."weight_format" + "magang"."weight_bimbingan" + "magang"."weight_ketepatan" = 100 and "magang"."weight_pendahuluan" + "magang"."weight_teori" + "magang"."weight_pembahasan" + "magang"."weight_presentasi" + "magang"."weight_materi" = 100));--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD CONSTRAINT "tugas_akhir_weights" CHECK (("tugas_akhir"."weight_format" is null and "tugas_akhir"."weight_bimbingan" is null and "tugas_akhir"."weight_ketepatan" is null and "tugas_akhir"."weight_pendahuluan" is null and "tugas_akhir"."weight_teori" is null and "tugas_akhir"."weight_pembahasan" is null and "tugas_akhir"."weight_presentasi" is null and "tugas_akhir"."weight_materi" is null)
    or ("tugas_akhir"."weight_format" is not null and "tugas_akhir"."weight_format" between 0 and 100 and "tugas_akhir"."weight_bimbingan" is not null and "tugas_akhir"."weight_bimbingan" between 0 and 100 and "tugas_akhir"."weight_ketepatan" is not null and "tugas_akhir"."weight_ketepatan" between 0 and 100 and "tugas_akhir"."weight_pendahuluan" is not null and "tugas_akhir"."weight_pendahuluan" between 0 and 100 and "tugas_akhir"."weight_teori" is not null and "tugas_akhir"."weight_teori" between 0 and 100 and "tugas_akhir"."weight_pembahasan" is not null and "tugas_akhir"."weight_pembahasan" between 0 and 100 and "tugas_akhir"."weight_presentasi" is not null and "tugas_akhir"."weight_presentasi" between 0 and 100 and "tugas_akhir"."weight_materi" is not null and "tugas_akhir"."weight_materi" between 0 and 100
      and "tugas_akhir"."weight_format" + "tugas_akhir"."weight_bimbingan" + "tugas_akhir"."weight_ketepatan" = 100 and "tugas_akhir"."weight_pendahuluan" + "tugas_akhir"."weight_teori" + "tugas_akhir"."weight_pembahasan" + "tugas_akhir"."weight_presentasi" + "tugas_akhir"."weight_materi" = 100));