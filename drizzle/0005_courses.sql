CREATE TABLE "courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"sks" integer NOT NULL,
	"weight_kehadiran" integer NOT NULL,
	"weight_tugas" integer NOT NULL,
	"weight_praktik" integer NOT NULL,
	"weight_ujian" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "courses_code_unique" UNIQUE("code"),
	CONSTRAINT "courses_code_format" CHECK ("courses"."code" = upper(btrim("courses"."code"))),
	CONSTRAINT "courses_sks_range" CHECK ("courses"."sks" between 1 and 20),
	CONSTRAINT "courses_weights_range" CHECK ("courses"."weight_kehadiran" between 0 and 100 and "courses"."weight_tugas" between 0 and 100 and "courses"."weight_praktik" between 0 and 100 and "courses"."weight_ujian" between 0 and 100),
	CONSTRAINT "courses_weights_sum_100" CHECK ("courses"."weight_kehadiran" + "courses"."weight_tugas" + "courses"."weight_praktik" + "courses"."weight_ujian" = 100)
);
