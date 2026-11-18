CREATE TYPE "public"."role" AS ENUM('admin_sistem', 'staf_akademik', 'pimpinan', 'dosen', 'mahasiswa', 'calon_mahasiswa');--> statement-breakpoint
CREATE TYPE "public"."level" AS ENUM('d1', 'd2', 'd3');--> statement-breakpoint
CREATE TYPE "public"."term_kind" AS ENUM('ganjil', 'genap');--> statement-breakpoint
CREATE TYPE "public"."alumni_status" AS ENUM('alumni', 'landbase', 'on_board');--> statement-breakpoint
CREATE TYPE "public"."gender" AS ENUM('l', 'p');--> statement-breakpoint
CREATE TYPE "public"."study_status" AS ENUM('in_house', 'training', 'cuti', 'keluar', 'lulus', 'naik_program');--> statement-breakpoint
CREATE TYPE "public"."lulus_via" AS ENUM('unggah', 'luluskan');--> statement-breakpoint
CREATE TYPE "public"."wisuda_outcome" AS ENUM('hadir', 'tidak_hadir', 'tidak_ikut');--> statement-breakpoint
CREATE TYPE "public"."partner_type" AS ENUM('restaurant', 'hotel');--> statement-breakpoint
CREATE TYPE "public"."magang_end" AS ENUM('kembali', 'berhenti');--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip" text,
	"user_agent" text
);
--> statement-breakpoint
CREATE TABLE "user_roles" (
	"user_id" uuid NOT NULL,
	"role" "role" NOT NULL,
	CONSTRAINT "user_roles_user_id_role_pk" PRIMARY KEY("user_id","role")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"password_hash" text NOT NULL,
	"must_change_password" boolean DEFAULT true NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_email_normalized" CHECK ("users"."email" = lower(btrim("users"."email"))),
	CONSTRAINT "users_phone_format" CHECK ("users"."phone" ~ '^([+]62|0)[0-9]{8,13}$')
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_logs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor_id" uuid,
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" text,
	"before" jsonb,
	"after" jsonb,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"original_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"storage_path" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "files_storage_path_unique" UNIQUE("storage_path")
);
--> statement-breakpoint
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
--> statement-breakpoint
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
CREATE TABLE "cohorts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"jurusan_id" uuid NOT NULL,
	"level" "level" NOT NULL,
	"intake_year" integer NOT NULL,
	"label" text NOT NULL,
	"current_semester" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cohorts_jurusan_level_year_label_key" UNIQUE("jurusan_id","level","intake_year","label"),
	CONSTRAINT "cohorts_intake_year_range" CHECK ("cohorts"."intake_year" between 2000 and 2100),
	CONSTRAINT "cohorts_label_format" CHECK ("cohorts"."label" ~ '^[A-Z0-9]{1,3}$'),
	CONSTRAINT "cohorts_semester_min" CHECK ("cohorts"."current_semester" >= 1)
);
--> statement-breakpoint
CREATE TABLE "cohort_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"cohort_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "status_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"status" "study_status" NOT NULL,
	"started_on" date,
	"reason" text,
	"current" boolean NOT NULL,
	"magang_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_periods_reason_needed" CHECK (("status_periods"."status" in ('cuti', 'keluar')) = ("status_periods"."reason" is not null)),
	CONSTRAINT "status_periods_reason_trimmed" CHECK ("status_periods"."reason" = btrim("status_periods"."reason") and "status_periods"."reason" <> ''),
	CONSTRAINT "status_periods_started_floor" CHECK ("status_periods"."started_on" >= '2000-01-01')
);
--> statement-breakpoint
CREATE TABLE "student_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_id" uuid NOT NULL,
	"jurusan_id" uuid NOT NULL,
	"level" "level" NOT NULL,
	"intake_year" integer NOT NULL,
	"angkatan" integer NOT NULL,
	"alumni_status" "alumni_status",
	"alumni_since" date,
	"workplace" text,
	"previous_profile_id" uuid,
	"came_from_level" "level",
	"from_import" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "student_profiles_previous_profile_id_unique" UNIQUE("previous_profile_id"),
	CONSTRAINT "student_profiles_id_student" UNIQUE("id","student_id"),
	CONSTRAINT "student_profiles_intake_year_range" CHECK ("student_profiles"."intake_year" between 2000 and 2100),
	CONSTRAINT "student_profiles_angkatan_range" CHECK ("student_profiles"."angkatan" between 1 and 999),
	CONSTRAINT "student_profiles_alumni_since_floor" CHECK ("student_profiles"."alumni_since" >= '2000-01-01'),
	CONSTRAINT "student_profiles_alumni_since_fits" CHECK ("student_profiles"."alumni_since" is null or "student_profiles"."alumni_status" is not null),
	CONSTRAINT "student_profiles_workplace_fits" CHECK ("student_profiles"."workplace" is null or ("student_profiles"."alumni_status" is not null and "student_profiles"."alumni_status" in ('landbase', 'on_board') and "student_profiles"."workplace" = btrim("student_profiles"."workplace") and "student_profiles"."workplace" <> '')),
	CONSTRAINT "student_profiles_alumni_since_needed" CHECK ("student_profiles"."alumni_status" is null or "student_profiles"."alumni_since" is not null),
	CONSTRAINT "student_profiles_workplace_needed" CHECK ("student_profiles"."alumni_status" is null or "student_profiles"."alumni_status" = 'alumni' or "student_profiles"."workplace" is not null),
	CONSTRAINT "student_profiles_came_from_alone" CHECK ("student_profiles"."came_from_level" is null or "student_profiles"."previous_profile_id" is null),
	CONSTRAINT "student_profiles_came_from_lower" CHECK ("student_profiles"."came_from_level" is null or "student_profiles"."came_from_level" < "student_profiles"."level")
);
--> statement-breakpoint
CREATE TABLE "students" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"nim" text NOT NULL,
	"nik" text,
	"gender" "gender" NOT NULL,
	"total_fee" bigint,
	"paid_amount" bigint,
	"outstanding_balance" bigint GENERATED ALWAYS AS ("total_fee" - "paid_amount") STORED,
	"balance_updated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "students_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "students_nim_unique" UNIQUE("nim"),
	CONSTRAINT "students_nik_unique" UNIQUE("nik"),
	CONSTRAINT "students_nim_normalized" CHECK ("students"."nim" = upper(btrim("students"."nim"))),
	CONSTRAINT "students_nim_format" CHECK ("students"."nim" ~ '^[A-Z0-9][A-Z0-9./-]{2,19}$'),
	CONSTRAINT "students_nik_format" CHECK ("students"."nik" ~ '^[0-9]{16}$'),
	CONSTRAINT "students_paid_min" CHECK ("students"."paid_amount" >= 0),
	CONSTRAINT "students_total_min" CHECK ("students"."total_fee" >= 0),
	CONSTRAINT "students_total_needs_paid" CHECK ("students"."total_fee" is null or "students"."paid_amount" is not null)
);
--> statement-breakpoint
CREATE TABLE "employee_profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"employee_number" text,
	"position" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_profiles_employeeNumber_unique" UNIQUE("employee_number")
);
--> statement-breakpoint
CREATE TABLE "class_offerings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"term_id" uuid NOT NULL,
	"cohort_id" uuid NOT NULL,
	"course_id" uuid NOT NULL,
	"semester" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "class_offerings_term_cohort_course_key" UNIQUE("term_id","cohort_id","course_id"),
	CONSTRAINT "class_offerings_semester_min" CHECK ("class_offerings"."semester" >= 1)
);
--> statement-breakpoint
CREATE TABLE "enrollments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"offering_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enrollments_student_offering_key" UNIQUE("student_profile_id","offering_id")
);
--> statement-breakpoint
CREATE TABLE "offering_lecturers" (
	"offering_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "offering_lecturers_offering_id_user_id_pk" PRIMARY KEY("offering_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "offering_slots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"offering_id" uuid NOT NULL,
	"day" integer NOT NULL,
	"starts_at" time NOT NULL,
	"ends_at" time NOT NULL,
	"room" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offering_slots_day_range" CHECK ("offering_slots"."day" between 1 and 7),
	CONSTRAINT "offering_slots_time_order" CHECK ("offering_slots"."ends_at" > "offering_slots"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "graduation_rounds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"registration_closes_on" date NOT NULL,
	"payment_instructions" text NOT NULL,
	"ceremony_at" timestamp with time zone,
	"location" text,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "graduation_rounds_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "wisuda_entries" (
	"round_id" uuid NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"tidak_ikut_reason" text,
	"tidak_ikut_auto" boolean DEFAULT false NOT NULL,
	"outcome" "wisuda_outcome",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wisuda_entries_round_id_student_profile_id_pk" PRIMARY KEY("round_id","student_profile_id"),
	CONSTRAINT "wisuda_entries_tidak_ikut_reason" CHECK ("wisuda_entries"."outcome" is distinct from 'tidak_ikut' or "wisuda_entries"."tidak_ikut_reason" is not null),
	CONSTRAINT "wisuda_entries_reason_only_tidak_ikut" CHECK ("wisuda_entries"."outcome" is null or "wisuda_entries"."outcome" = 'tidak_ikut' or "wisuda_entries"."tidak_ikut_reason" is null),
	CONSTRAINT "wisuda_entries_auto_is_tidak_ikut" CHECK (not "wisuda_entries"."tidak_ikut_auto" or ("wisuda_entries"."outcome" is not distinct from 'tidak_ikut' and "wisuda_entries"."tidak_ikut_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "wisuda_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"lulus_via" "lulus_via" NOT NULL,
	"fee_paid_at" timestamp with time zone,
	"batal_reason" text,
	"batal_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wisuda_records_studentProfileId_unique" UNIQUE("student_profile_id"),
	CONSTRAINT "wisuda_records_batal_whole" CHECK (("wisuda_records"."batal_reason" is null) = ("wisuda_records"."batal_at" is null))
);
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TABLE "magang" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"supervisor_id" uuid NOT NULL,
	"ended_on" date,
	"ended_as" "magang_end",
	"from_import" boolean DEFAULT false NOT NULL,
	"laporan_drive_id" text,
	"laporan_name" text,
	"laporan_received_on" date,
	"laporan_received_at" timestamp with time zone,
	"ended_by_laporan" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "magang_id_profile" UNIQUE("id","student_profile_id"),
	CONSTRAINT "magang_end_pair" CHECK (("magang"."ended_on" is null) = ("magang"."ended_as" is null)),
	CONSTRAINT "magang_ended_floor" CHECK ("magang"."ended_on" >= '2000-01-01'),
	CONSTRAINT "magang_laporan_whole" CHECK (("magang"."laporan_drive_id" is null) = ("magang"."laporan_name" is null) and ("magang"."laporan_drive_id" is null) = ("magang"."laporan_received_on" is null)
    and ("magang"."laporan_drive_id" is null) = ("magang"."laporan_received_at" is null)),
	CONSTRAINT "magang_laporan_kembali" CHECK ("magang"."laporan_drive_id" is null or "magang"."ended_as" is not distinct from 'kembali'),
	CONSTRAINT "magang_laporan_after_end" CHECK ("magang"."laporan_received_on" >= "magang"."ended_on"),
	CONSTRAINT "magang_ended_by_laporan" CHECK (not "magang"."ended_by_laporan" or "magang"."laporan_drive_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "magang_places" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"magang_id" uuid NOT NULL,
	"partner_id" uuid NOT NULL,
	"started_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "magang_places_started_floor" CHECK ("magang_places"."started_on" >= '2000-01-01')
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curriculum_package_courses" ADD CONSTRAINT "curriculum_package_courses_package_id_curriculum_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."curriculum_packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curriculum_package_courses" ADD CONSTRAINT "curriculum_package_courses_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curriculum_packages" ADD CONSTRAINT "curriculum_packages_jurusan_id_jurusan_id_fk" FOREIGN KEY ("jurusan_id") REFERENCES "public"."jurusan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohorts" ADD CONSTRAINT "cohorts_jurusan_id_jurusan_id_fk" FOREIGN KEY ("jurusan_id") REFERENCES "public"."jurusan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohort_memberships" ADD CONSTRAINT "cohort_memberships_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cohort_memberships" ADD CONSTRAINT "cohort_memberships_cohort_id_cohorts_id_fk" FOREIGN KEY ("cohort_id") REFERENCES "public"."cohorts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "public"."students"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_entry_fk" FOREIGN KEY ("student_profile_id","student_id") REFERENCES "public"."student_profiles"("id","student_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_periods" ADD CONSTRAINT "status_periods_magang_fk" FOREIGN KEY ("magang_id","student_profile_id") REFERENCES "public"."magang"("id","student_profile_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "public"."students"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_jurusan_id_jurusan_id_fk" FOREIGN KEY ("jurusan_id") REFERENCES "public"."jurusan"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_previous_profile_id_student_profiles_id_fk" FOREIGN KEY ("previous_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "students" ADD CONSTRAINT "students_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_profiles" ADD CONSTRAINT "employee_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD CONSTRAINT "class_offerings_term_id_terms_id_fk" FOREIGN KEY ("term_id") REFERENCES "public"."terms"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD CONSTRAINT "class_offerings_cohort_id_cohorts_id_fk" FOREIGN KEY ("cohort_id") REFERENCES "public"."cohorts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_offerings" ADD CONSTRAINT "class_offerings_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrollments" ADD CONSTRAINT "enrollments_offering_id_class_offerings_id_fk" FOREIGN KEY ("offering_id") REFERENCES "public"."class_offerings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offering_lecturers" ADD CONSTRAINT "offering_lecturers_offering_id_class_offerings_id_fk" FOREIGN KEY ("offering_id") REFERENCES "public"."class_offerings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offering_lecturers" ADD CONSTRAINT "offering_lecturers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offering_slots" ADD CONSTRAINT "offering_slots_offering_id_class_offerings_id_fk" FOREIGN KEY ("offering_id") REFERENCES "public"."class_offerings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_round_id_graduation_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."graduation_rounds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_record_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."wisuda_records"("student_profile_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wisuda_records" ADD CONSTRAINT "wisuda_records_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang" ADD CONSTRAINT "magang_supervisor_id_users_id_fk" FOREIGN KEY ("supervisor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang_places" ADD CONSTRAINT "magang_places_magang_id_magang_id_fk" FOREIGN KEY ("magang_id") REFERENCES "public"."magang"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "magang_places" ADD CONSTRAINT "magang_places_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sessions_user_id_index" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "audit_logs_created_at_index" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_action_entity_id_created_at_index" ON "audit_logs" USING btree ("action","entity_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_entity_type_entity_id_index" ON "audit_logs" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "terms_one_active" ON "terms" USING btree ("is_active") WHERE "terms"."is_active";--> statement-breakpoint
CREATE UNIQUE INDEX "cohort_memberships_one_open" ON "cohort_memberships" USING btree ("student_profile_id") WHERE "cohort_memberships"."ended_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "status_periods_seq" ON "status_periods" USING btree ("student_profile_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "status_periods_one_current" ON "status_periods" USING btree ("student_profile_id") WHERE "status_periods"."current";--> statement-breakpoint
CREATE UNIQUE INDEX "status_periods_one_studying" ON "status_periods" USING btree ("student_id") WHERE "status_periods"."current" and "status_periods"."status" in ('in_house', 'training', 'cuti');--> statement-breakpoint
CREATE UNIQUE INDEX "student_profiles_one_per_program" ON "student_profiles" USING btree ("student_id","jurusan_id","level");--> statement-breakpoint
CREATE UNIQUE INDEX "graduation_rounds_one_open" ON "graduation_rounds" USING btree ((true)) WHERE "graduation_rounds"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "wisuda_entries_student" ON "wisuda_entries" USING btree ("student_profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partners_name_unique" ON "partners" USING btree (lower(regexp_replace(btrim("name"), '\s+', ' ', 'g')));--> statement-breakpoint
CREATE INDEX "magang_profile_latest" ON "magang" USING btree ("student_profile_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "magang_one_ongoing" ON "magang" USING btree ("student_profile_id") WHERE "magang"."ended_as" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "magang_places_one_per_day" ON "magang_places" USING btree ("magang_id","started_on");--> statement-breakpoint
CREATE UNIQUE INDEX "magang_places_one_undated" ON "magang_places" USING btree ("magang_id") WHERE "magang_places"."started_on" is null;--> statement-breakpoint
CREATE VIEW "public"."current_periods" AS (select "status_periods"."student_profile_id" as student_profile_id, "status_periods"."status" as status, "status_periods"."started_on" as since,
  "status_periods"."reason" as reason, "status_periods"."seq" as seq from "status_periods" where "status_periods"."current");--> statement-breakpoint
CREATE VIEW "public"."wisuda_status" AS (select w.student_profile_id, w.record_id, w.word, w.round_id, w.fee_paid_at, w.lunas,
  case when w.word = 'menunggu' then case
    when w.last_outcome in ('tidak_ikut', 'tidak_hadir') then w.last_outcome::text
    when w.open_round_id is not null then 'lulus_setelah_tutup'
    else 'belum_ada_gelombang' end end as waiting_because,
  w.last_round_id, w.last_round_name,
  case when w.word = 'tidak_ikut' then w.open_reason when w.word = 'menunggu' and w.last_outcome = 'tidak_ikut' then w.last_reason end as tidak_ikut_reason
  from (select r.student_profile_id, r.id as record_id, r.fee_paid_at, o.round_id, o.tidak_ikut_reason as open_reason, g.id as open_round_id, l.lunas,
    last.round_id as last_round_id, last.name as last_round_name, last.outcome as last_outcome, last.tidak_ikut_reason as last_reason,
    case
      when exists (select 1 from wisuda_entries h where h.student_profile_id = r.student_profile_id and h.outcome = 'hadir') then 'sudah_diwisuda'
      when r.batal_at is not null then 'batal'
      when o.round_id is null then 'menunggu'
      when o.tidak_ikut_reason is not null then 'tidak_ikut'
      when r.fee_paid_at is null then 'belum_bayar'
      when not l.lunas then 'belum_lunas'
      else 'terdaftar' end as word
    from wisuda_records r
    join student_profiles p on p.id = r.student_profile_id
    join students s on s.id = p.student_id
    cross join lateral (select exists (select 1 from student_profiles n where n.previous_profile_id = p.id) or coalesce(s.outstanding_balance <= 0, false) as lunas) l
    left join graduation_rounds g on g.closed_at is null
    left join wisuda_entries o on o.round_id = g.id and o.student_profile_id = r.student_profile_id
    left join lateral (select e.round_id, c.name, e.outcome, e.tidak_ikut_reason from wisuda_entries e join graduation_rounds c on c.id = e.round_id
      where e.student_profile_id = r.student_profile_id and c.closed_at is not null order by c.closed_at desc limit 1) last on true) w);--> statement-breakpoint
CREATE VIEW "public"."latest_magang" AS (select distinct on ("magang"."student_profile_id") "magang"."id" as magang_id, "magang"."student_profile_id" as student_profile_id,
  "magang"."supervisor_id" as supervisor_id, "magang_places"."partner_id" as partner_id, "magang_places"."started_on" as place_since,
  first_value("magang_places"."started_on") over (partition by "magang_places"."magang_id" order by "magang_places"."started_on" asc nulls first) as started_on,
  "magang"."ended_on" as ended_on, "magang"."ended_as" as ended_as,
  "magang"."laporan_drive_id" as laporan_drive_id, "magang"."laporan_name" as laporan_name, "magang"."laporan_received_on" as laporan_received_on
  from "magang" join "magang_places" on "magang_places"."magang_id" = "magang"."id"
  order by "magang"."student_profile_id", "magang"."created_at" desc, "magang_places"."started_on" desc nulls last);--> statement-breakpoint
-- Written by hand: Drizzle can't express triggers. Everything below is kept from the migrations this baseline replaces.
CREATE FUNCTION students_phone_required() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM students s JOIN users u ON u.id = s.user_id
    WHERE u.phone IS NULL AND (CASE WHEN TG_TABLE_NAME = 'students' THEN s.id = NEW.id ELSE u.id = NEW.id END)
  ) THEN
    RAISE EXCEPTION 'No HP mahasiswa wajib diisi' USING ERRCODE = 'check_violation', CONSTRAINT = 'students_phone_required';
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER students_phone_required AFTER INSERT OR UPDATE OF user_id ON students FOR EACH ROW EXECUTE FUNCTION students_phone_required();--> statement-breakpoint
CREATE TRIGGER users_phone_required AFTER UPDATE OF phone ON users FOR EACH ROW EXECUTE FUNCTION students_phone_required();--> statement-breakpoint
CREATE FUNCTION student_profiles_alumni_needs_lulus() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'student_profiles' THEN
    IF NEW.alumni_status IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM status_periods WHERE student_profile_id = NEW.id AND current AND status = 'lulus'
    ) THEN
      RAISE EXCEPTION 'Status alumni hanya untuk mahasiswa Lulus' USING ERRCODE = 'check_violation', CONSTRAINT = 'student_profiles_alumni_needs_lulus';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM student_profiles WHERE id = OLD.student_profile_id AND alumni_status IS NOT NULL) THEN
    RAISE EXCEPTION 'Status alumni hanya untuk mahasiswa Lulus' USING ERRCODE = 'check_violation', CONSTRAINT = 'student_profiles_alumni_needs_lulus';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER student_profiles_alumni_needs_lulus BEFORE INSERT OR UPDATE OF alumni_status ON student_profiles FOR EACH ROW EXECUTE FUNCTION student_profiles_alumni_needs_lulus();--> statement-breakpoint
CREATE TRIGGER status_periods_lulus_kept BEFORE DELETE OR UPDATE OF current, status ON status_periods FOR EACH ROW WHEN (OLD.status = 'lulus' AND OLD.current) EXECUTE FUNCTION student_profiles_alumni_needs_lulus();
