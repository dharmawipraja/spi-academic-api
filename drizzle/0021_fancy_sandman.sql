CREATE TYPE "public"."exam" AS ENUM('ujian_laporan', 'tugas_akhir');--> statement-breakpoint
CREATE TYPE "public"."grader_role" AS ENUM('pembimbing', 'penguji_1', 'penguji_2');--> statement-breakpoint
CREATE TABLE "exam_grades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam" "exam" NOT NULL,
	"magang_id" uuid,
	"tugas_akhir_id" uuid,
	"role" "grader_role" NOT NULL,
	"dosen_id" uuid,
	"score_kehadiran" numeric(5, 2),
	"score_tugas" numeric(5, 2),
	"score_sikap" numeric(5, 2),
	"score_praktik" numeric(5, 2),
	"score_ujian" numeric(5, 2),
	"scored_by_id" uuid,
	"scored_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exam_grades_magang_role" UNIQUE("magang_id","role"),
	CONSTRAINT "exam_grades_tugas_akhir_role" UNIQUE("tugas_akhir_id","role"),
	CONSTRAINT "exam_grades_target" CHECK (("exam_grades"."exam" = 'ujian_laporan') = ("exam_grades"."magang_id" is not null) and ("exam_grades"."exam" = 'tugas_akhir') = ("exam_grades"."tugas_akhir_id" is not null)),
	CONSTRAINT "exam_grades_pembimbing_dosen" CHECK (("exam_grades"."dosen_id" is null) = ("exam_grades"."exam" = 'ujian_laporan' and "exam_grades"."role" = 'pembimbing')),
	CONSTRAINT "exam_grades_scores_range" CHECK ("exam_grades"."score_kehadiran" between 0 and 100 and "exam_grades"."score_tugas" between 0 and 100 and "exam_grades"."score_sikap" between 0 and 100
    and "exam_grades"."score_praktik" between 0 and 100 and "exam_grades"."score_ujian" between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_kehadiran" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_tugas" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_sikap" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_praktik" integer;--> statement-breakpoint
ALTER TABLE "magang" ADD COLUMN "weight_ujian" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_kehadiran" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_tugas" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_sikap" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_praktik" integer;--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD COLUMN "weight_ujian" integer;--> statement-breakpoint
ALTER TABLE "exam_grades" ADD CONSTRAINT "exam_grades_magang_id_magang_id_fk" FOREIGN KEY ("magang_id") REFERENCES "public"."magang"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_grades" ADD CONSTRAINT "exam_grades_tugas_akhir_id_tugas_akhir_id_fk" FOREIGN KEY ("tugas_akhir_id") REFERENCES "public"."tugas_akhir"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_grades" ADD CONSTRAINT "exam_grades_dosen_id_users_id_fk" FOREIGN KEY ("dosen_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_grades" ADD CONSTRAINT "exam_grades_scored_by_id_users_id_fk" FOREIGN KEY ("scored_by_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_weights" CHECK (("magang"."weight_kehadiran" is null and "magang"."weight_tugas" is null and "magang"."weight_sikap" is null and "magang"."weight_praktik" is null and "magang"."weight_ujian" is null)
    or ("magang"."weight_kehadiran" is not null and "magang"."weight_kehadiran" between 0 and 100 and "magang"."weight_tugas" is not null and "magang"."weight_tugas" between 0 and 100 and "magang"."weight_sikap" is not null and "magang"."weight_sikap" between 0 and 100 and "magang"."weight_praktik" is not null and "magang"."weight_praktik" between 0 and 100 and "magang"."weight_ujian" is not null and "magang"."weight_ujian" between 0 and 100 and "magang"."weight_kehadiran" + "magang"."weight_tugas" + "magang"."weight_sikap" + "magang"."weight_praktik" + "magang"."weight_ujian" = 100));--> statement-breakpoint
ALTER TABLE "tugas_akhir" ADD CONSTRAINT "tugas_akhir_weights" CHECK (("tugas_akhir"."weight_kehadiran" is null and "tugas_akhir"."weight_tugas" is null and "tugas_akhir"."weight_sikap" is null and "tugas_akhir"."weight_praktik" is null and "tugas_akhir"."weight_ujian" is null)
    or ("tugas_akhir"."weight_kehadiran" is not null and "tugas_akhir"."weight_kehadiran" between 0 and 100 and "tugas_akhir"."weight_tugas" is not null and "tugas_akhir"."weight_tugas" between 0 and 100 and "tugas_akhir"."weight_sikap" is not null and "tugas_akhir"."weight_sikap" between 0 and 100 and "tugas_akhir"."weight_praktik" is not null and "tugas_akhir"."weight_praktik" between 0 and 100 and "tugas_akhir"."weight_ujian" is not null and "tugas_akhir"."weight_ujian" between 0 and 100 and "tugas_akhir"."weight_kehadiran" + "tugas_akhir"."weight_tugas" + "tugas_akhir"."weight_sikap" + "tugas_akhir"."weight_praktik" + "tugas_akhir"."weight_ujian" = 100));