-- Wisuda stores facts (spec 2026-11-18 §6.1): a wisuda record per Lulus entry (fee tick, Batal wisuda) and an entry per
-- gelombang joined (Tidak ikut, the outcome at closing); the view wisuda_status works out each student's word from them.
-- graduation_candidates and graduation_results, with their stored status, go. Empties the student data first, as 0041,
-- 0042, 0044, 0045 and 0046 do: there is no data to protect before the first deploy, and no code for old data.
-- The TRUNCATE empties exactly these tables, through the foreign keys that point at students: students, student_profiles, cohort_memberships (kelas memberships), enrollments (kelas kuliah), magang, magang_places, status_periods, graduation_candidates and graduation_results.
TRUNCATE "students" CASCADE;--> statement-breakpoint
DROP TABLE "graduation_candidates" CASCADE;--> statement-breakpoint
DROP TABLE "graduation_results" CASCADE;--> statement-breakpoint
DROP TYPE "public"."graduation_status";--> statement-breakpoint
DROP TYPE "public"."graduation_outcome";--> statement-breakpoint
CREATE TYPE "public"."wisuda_outcome" AS ENUM('hadir', 'tidak_hadir', 'tidak_ikut');--> statement-breakpoint
CREATE TABLE "wisuda_entries" (
	"round_id" uuid NOT NULL,
	"student_profile_id" uuid NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"tidak_ikut_reason" text,
	"outcome" "wisuda_outcome",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "wisuda_entries_round_id_student_profile_id_pk" PRIMARY KEY("round_id","student_profile_id"),
	CONSTRAINT "wisuda_entries_tidak_ikut_reason" CHECK ("wisuda_entries"."outcome" is distinct from 'tidak_ikut' or "wisuda_entries"."tidak_ikut_reason" is not null)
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
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_round_id_graduation_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."graduation_rounds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wisuda_entries" ADD CONSTRAINT "wisuda_entries_record_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."wisuda_records"("student_profile_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wisuda_records" ADD CONSTRAINT "wisuda_records_student_profile_id_student_profiles_id_fk" FOREIGN KEY ("student_profile_id") REFERENCES "public"."student_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "wisuda_entries_student" ON "wisuda_entries" USING btree ("student_profile_id");--> statement-breakpoint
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
      where e.student_profile_id = r.student_profile_id and c.closed_at is not null order by c.closed_at desc limit 1) last on true) w);