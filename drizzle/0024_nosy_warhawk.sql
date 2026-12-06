CREATE TABLE "app_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"school_name_id" text DEFAULT 'Sekolah Perhotelan Internasional' NOT NULL,
	"school_short_name" text DEFAULT 'SPI' NOT NULL,
	"school_name_en" text DEFAULT 'International Hotel School' NOT NULL,
	"license_number" text DEFAULT '321/11/2972/DT/DPMPTSP/2019' NOT NULL,
	"city" text DEFAULT 'Denpasar' NOT NULL,
	"director_name" text DEFAULT 'Hadi Suyatno, SE' NOT NULL,
	"head_of_education_name" text DEFAULT 'Ni Made Rai Yeni, S.Fil.H' NOT NULL,
	"jurusan_label" text DEFAULT 'Perhotelan' NOT NULL,
	"program_name_d1" text DEFAULT 'Tingkat Dasar Satu Tahun' NOT NULL,
	"program_name_d2" text DEFAULT 'Tingkat Madya Dua Tahun' NOT NULL,
	"program_name_d3" text DEFAULT 'Tingkat Utama Tiga Tahun' NOT NULL,
	"next_certificate_number" integer DEFAULT 1 NOT NULL,
	"confirmed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_settings_single_row" CHECK ("app_settings"."id"),
	CONSTRAINT "app_settings_next_certificate_number_min" CHECK ("app_settings"."next_certificate_number" >= 1),
	CONSTRAINT "app_settings_text_format" CHECK (("app_settings"."school_name_id" = btrim("app_settings"."school_name_id") and length("app_settings"."school_name_id") between 1 and 200) and ("app_settings"."school_short_name" = btrim("app_settings"."school_short_name") and length("app_settings"."school_short_name") between 1 and 200) and ("app_settings"."school_name_en" = btrim("app_settings"."school_name_en") and length("app_settings"."school_name_en") between 1 and 200) and ("app_settings"."license_number" = btrim("app_settings"."license_number") and length("app_settings"."license_number") between 1 and 200) and ("app_settings"."city" = btrim("app_settings"."city") and length("app_settings"."city") between 1 and 200) and ("app_settings"."director_name" = btrim("app_settings"."director_name") and length("app_settings"."director_name") between 1 and 200) and ("app_settings"."head_of_education_name" = btrim("app_settings"."head_of_education_name") and length("app_settings"."head_of_education_name") between 1 and 200) and ("app_settings"."jurusan_label" = btrim("app_settings"."jurusan_label") and length("app_settings"."jurusan_label") between 1 and 200) and ("app_settings"."program_name_d1" = btrim("app_settings"."program_name_d1") and length("app_settings"."program_name_d1") between 1 and 200) and ("app_settings"."program_name_d2" = btrim("app_settings"."program_name_d2") and length("app_settings"."program_name_d2") between 1 and 200) and ("app_settings"."program_name_d3" = btrim("app_settings"."program_name_d3") and length("app_settings"."program_name_d3") between 1 and 200))
);
--> statement-breakpoint
-- The one settings row, with the template's values
insert into app_settings default values;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "certificate_number" integer;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_certificate_number_unique" UNIQUE("certificate_number");--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_certificate_number_min" CHECK ("student_profiles"."certificate_number" > 0);