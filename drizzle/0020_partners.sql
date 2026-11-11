CREATE TYPE "public"."partner_type" AS ENUM('restaurant', 'hotel');--> statement-breakpoint
CREATE TABLE "partners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" "partner_type" NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"mou_drive_id" text,
	"mou_name" text,
	"mou_uploaded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "partners_term" CHECK ("partners"."end_date" >= "partners"."start_date")
);
