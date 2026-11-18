-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, status_periods, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, wisuda_records and wisuda_entries (users, partners and gelombang stay).
-- Empties the student data first, as 0041, 0042, 0044 and 0048 do. Nothing is backfilled: there is no data to protect before
-- the first deploy, and the migrations are squashed into one baseline later.
-- student_profiles.from_import: the Excel import made the entry. Only such an entry may have a first status period with no
-- day (rule in src/db/invariants.ts).
-- wisuda_entries.tidak_ikut_auto: closing wrote the Tidak ikut reason itself ("belum bayar biaya wisuda" or "biaya kuliah
-- belum lunas"), not staff.
-- wisuda_entries_reason_only_tidak_ikut: an entry ending Hadir or Tidak hadir carries no Tidak ikut reason.
-- student_profiles_alumni_since_floor: an Alumni sejak before 2000 (a typo such as 0202) is refused by the table.
TRUNCATE "students" CASCADE;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "from_import" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD COLUMN "tidak_ikut_auto" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_alumni_since_floor" CHECK ("student_profiles"."alumni_since" >= '2000-01-01');--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_reason_only_tidak_ikut" CHECK ("wisuda_entries"."outcome" is null or "wisuda_entries"."outcome" = 'tidak_ikut' or "wisuda_entries"."tidak_ikut_reason" is null);--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_auto_is_tidak_ikut" CHECK (not "wisuda_entries"."tidak_ikut_auto" or ("wisuda_entries"."outcome" is not distinct from 'tidak_ikut' and "wisuda_entries"."tidak_ikut_reason" is not null));