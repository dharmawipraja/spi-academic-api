CREATE INDEX "audit_logs_actor_id_created_at_index" ON "audit_logs" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "cohort_memberships_student" ON "cohort_memberships" USING btree ("student_profile_id");--> statement-breakpoint
CREATE INDEX "cohort_memberships_cohort" ON "cohort_memberships" USING btree ("cohort_id");--> statement-breakpoint
CREATE INDEX "status_periods_student" ON "status_periods" USING btree ("student_id");--> statement-breakpoint
CREATE INDEX "enrollments_term" ON "enrollments" USING btree ("term_id");--> statement-breakpoint
CREATE INDEX "meeting_attendance_student" ON "meeting_attendance" USING btree ("student_profile_id");--> statement-breakpoint
CREATE INDEX "meeting_lecturers_user" ON "meeting_lecturers" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "offering_lecturers_user" ON "offering_lecturers" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "offering_slots_offering" ON "offering_slots" USING btree ("offering_id");--> statement-breakpoint
CREATE INDEX "exam_grades_dosen" ON "exam_grades" USING btree ("dosen_id");--> statement-breakpoint
CREATE INDEX "magang_supervisor" ON "magang" USING btree ("supervisor_id");