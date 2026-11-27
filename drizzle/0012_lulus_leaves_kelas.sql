-- Lulus now ends the kelas membership (the owner, 2026-11-27). Entries already Lulus leave their kelas now, which is after their
-- Lulus period was made, so Urungkan lulus finds and reopens it (students/classes.ts followStatus).
UPDATE "cohort_memberships" m SET "ended_at" = now()
FROM "status_periods" sp
WHERE sp."student_profile_id" = m."student_profile_id" AND sp."current" AND sp."status" = 'lulus' AND m."ended_at" IS NULL;
