CREATE TABLE "prior_course_grades" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"semester" integer NOT NULL,
	"sks" integer NOT NULL,
	"score" numeric(5, 2) NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prior_course_grades_entry_course" UNIQUE("student_profile_id","course_id"),
	CONSTRAINT "prior_course_grades_semester_range" CHECK ("prior_course_grades"."semester" between 1 and 6),
	CONSTRAINT "prior_course_grades_sks_positive" CHECK ("prior_course_grades"."sks" > 0),
	CONSTRAINT "prior_course_grades_score_range" CHECK ("prior_course_grades"."score" between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "prior_course_grades" ADD CONSTRAINT "prior_course_grades_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prior_course_grades" ADD CONSTRAINT "prior_course_grades_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prior_course_grades" ADD CONSTRAINT "prior_course_grades_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;