-- rollback-safe: the view is recreated with the same columns in the same order; only its lunas reads the new tick (SAK-111)
DROP VIEW "public"."wisuda_status";--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "lunas_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "lunas_confirmed_by" uuid;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_lunas_confirmed_by_users_id_fk" FOREIGN KEY ("lunas_confirmed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_lunas_confirmed_both" CHECK (("student_profiles"."lunas_confirmed_at" is null) = ("student_profiles"."lunas_confirmed_by" is null));--> statement-breakpoint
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
    cross join lateral (select exists (select 1 from student_profiles n where n.previous_profile_id = p.id) or case when s.total_fee is null then p.lunas_confirmed_at is not null else coalesce(s.outstanding_balance <= 0, false) end as lunas) l
    left join graduation_rounds g on g.closed_at is null
    left join wisuda_entries o on o.round_id = g.id and o.student_profile_id = r.student_profile_id
    left join lateral (select e.round_id, c.name, e.outcome, e.tidak_ikut_reason from wisuda_entries e join graduation_rounds c on c.id = e.round_id
      where e.student_profile_id = r.student_profile_id and c.closed_at is not null order by c.closed_at desc limit 1) last on true) w);