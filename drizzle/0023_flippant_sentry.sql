ALTER TABLE "jurusan" ADD COLUMN "name_indonesian" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "birth_place" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "birth_date" date;--> statement-breakpoint
ALTER TABLE "jurusan" ADD CONSTRAINT "jurusan_name_indonesian_format" CHECK ("jurusan"."name_indonesian" = btrim("jurusan"."name_indonesian") and length("jurusan"."name_indonesian") between 1 and 120);--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_birth_place_format" CHECK ("students"."birth_place" = btrim("students"."birth_place") and length("students"."birth_place") between 1 and 100);--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_birth_date_range" CHECK ("students"."birth_date" >= date '1950-01-01');