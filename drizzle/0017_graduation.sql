CREATE TYPE "public"."graduation_status" AS ENUM('calon', 'wisuda', 'tidak_ikut', 'sudah_diwisuda', 'dikeluarkan');--> statement-breakpoint
CREATE TYPE "public"."graduation_outcome" AS ENUM('sudah_diwisuda', 'tidak_ikut');--> statement-breakpoint
CREATE TABLE "graduation_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"laporan_drive_id" text NOT NULL,
	"laporan_name" text NOT NULL,
	"laporan_uploaded_at" timestamp with time zone NOT NULL,
	"laporan_uploaded_by_id" uuid,
	"fee_paid_at" timestamp with time zone,
	"fee_paid_by_id" uuid,
	"round_id" uuid,
	"status" "graduation_status" DEFAULT 'calon' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "graduation_candidates_studentProfileId_unique" UNIQUE("student_profile_id"),
	CONSTRAINT "graduation_candidates_reason" CHECK (("graduation_candidates"."status" in ('tidak_ikut', 'dikeluarkan')) = ("graduation_candidates"."reason" is not null)),
	CONSTRAINT "graduation_candidates_round" CHECK (case
    when "graduation_candidates"."status" in ('wisuda', 'tidak_ikut', 'sudah_diwisuda') then "graduation_candidates"."round_id" is not null
    when "graduation_candidates"."status" = 'dikeluarkan' then "graduation_candidates"."round_id" is null
    else true end)
);
--> statement-breakpoint
CREATE TABLE "graduation_results" (
	"round_id" uuid NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"outcome" "graduation_outcome" NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "graduation_results_round_id_student_profile_id_pk" PRIMARY KEY("round_id","student_profile_id")
);
--> statement-breakpoint
CREATE TABLE "graduation_rounds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"payment_deadline" date NOT NULL,
	"payment_instructions" text NOT NULL,
	"ceremony_at" timestamp with time zone,
	"location" text,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "graduation_rounds_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_laporan_uploaded_by_id_users_id_fk" FOREIGN KEY ("laporan_uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_fee_paid_by_id_users_id_fk" FOREIGN KEY ("fee_paid_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graduation_candidates" ADD CONSTRAINT "graduation_candidates_round_id_graduation_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."graduation_rounds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graduation_results" ADD CONSTRAINT "graduation_results_round_id_graduation_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."graduation_rounds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "graduation_results" ADD CONSTRAINT "graduation_results_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "graduation_rounds_one_open" ON "graduation_rounds" USING btree ((true)) WHERE "graduation_rounds"."closed_at" is null;