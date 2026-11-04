CREATE TYPE "public"."level" AS ENUM('d1', 'd2', 'd3');--> statement-breakpoint
CREATE TYPE "public"."term_kind" AS ENUM('ganjil', 'genap');--> statement-breakpoint
CREATE TABLE "jurusan" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jurusan_code_unique" UNIQUE("code"),
	CONSTRAINT "jurusan_code_format" CHECK ("jurusan"."code" ~ '^[A-Z]{2,5}$')
);
--> statement-breakpoint
CREATE TABLE "terms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"academic_year" integer NOT NULL,
	"kind" "term_kind" NOT NULL,
	"is_active" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terms_year_kind" UNIQUE("academic_year","kind"),
	CONSTRAINT "terms_year_range" CHECK ("terms"."academic_year" between 2000 and 2100)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "terms_one_active" ON "terms" USING btree ("is_active") WHERE "terms"."is_active";