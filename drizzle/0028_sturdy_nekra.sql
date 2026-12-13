ALTER TABLE "students" ADD COLUMN "emergency_name" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "emergency_relation" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "emergency_phone" text;--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_emergency_name_format" CHECK ("students"."emergency_name" = btrim("students"."emergency_name") and length("students"."emergency_name") between 1 and 200);--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_emergency_relation_format" CHECK ("students"."emergency_relation" = btrim("students"."emergency_relation") and length("students"."emergency_relation") between 1 and 50);--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_emergency_phone_format" CHECK ("students"."emergency_phone" ~ '^([+]62|0)[0-9]{8,13}$');--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_emergency_complete" CHECK (("students"."emergency_name" is null) = ("students"."emergency_relation" is null) and ("students"."emergency_name" is null) = ("students"."emergency_phone" is null));