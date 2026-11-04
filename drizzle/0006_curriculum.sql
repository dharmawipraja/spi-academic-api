CREATE TABLE "curriculum_package_courses" (
	"package_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	CONSTRAINT "curriculum_package_courses_package_id_course_id_pk" PRIMARY KEY("package_id","course_id")
);
--> statement-breakpoint
CREATE TABLE "curriculum_packages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurusan_id" uuid NOT NULL,
	"level" "level" NOT NULL,
	"semester" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "curriculum_packages_jurusan_level_semester_key" UNIQUE("jurusan_id","level","semester"),
	CONSTRAINT "curriculum_packages_semester_min" CHECK ("curriculum_packages"."semester" >= 1)
);
--> statement-breakpoint
ALTER TABLE "curriculum_package_courses" ADD CONSTRAINT "curriculum_package_courses_package_id_curriculum_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."curriculum_packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curriculum_package_courses" ADD CONSTRAINT "curriculum_package_courses_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curriculum_packages" ADD CONSTRAINT "curriculum_packages_jurusan_id_jurusan_id_fk" FOREIGN KEY ("jurusan_id") REFERENCES "public"."jurusan"("id") ON DELETE restrict ON UPDATE no action;