ALTER TABLE "student_profiles" ADD COLUMN "ojt_place" text;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "supervisor_id" uuid;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_supervisor_id_users_id_fk" FOREIGN KEY ("supervisor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_ojt_place_trimmed" CHECK ("student_profiles"."ojt_place" = btrim("student_profiles"."ojt_place") and "student_profiles"."ojt_place" <> '');