-- Hand-written: a hand add into a class of the student's own kelas was stamped 'manual' like a retake. Only a hand add made
-- while the student was not in that kelas is a retake (src/db/invariants.ts), so the others become kelas rows and leave
-- with a later kelas move. The previous release reads 'kelas' already, so a rollback still works.
UPDATE "enrollments" e SET "source" = 'kelas'
FROM "class_offerings" o
WHERE o."id" = e."offering_id" AND e."source" = 'manual'
AND NOT EXISTS (SELECT 1 FROM "audit_logs" a WHERE a."action" = 'enrollment.created' AND a."entity_type" = 'enrollment' AND a."entity_id" = e."id"::text
  AND NOT EXISTS (SELECT 1 FROM "cohort_memberships" m WHERE m."student_profile_id" = e."student_profile_id" AND m."cohort_id" = o."cohort_id"
    AND m."started_at" <= a."created_at" AND (m."ended_at" IS NULL OR m."ended_at" > a."created_at")));
