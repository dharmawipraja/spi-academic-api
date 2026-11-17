import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { DbOrTx } from './client.ts'

// The mahasiswa flow's rules, each a query for the rows that break it: zero rows is a pass. The random walk test checks
// them after every step, and src/scripts/check-data.ts runs them every night on production. A rule that only holds
// while a semester is active is reported as skipped without one, never as a pass.
export type Rule = { name: string; needsActiveTerm?: boolean; broken: SQL }

export const RULES: Rule[] = [
  { name: 'Lulus without a wisuda record, or a wisuda record on a student who is not Lulus', broken: sql`
    select s.nim, p.study_status, c.status from student_profiles p full join graduation_candidates c on c.student_profile_id = p.id
    left join students s on s.id = p.student_id where (p.study_status = 'lulus') <> (c.id is not null)` },
  { name: 'a candidate still calon, wisuda or tidak_ikut inside a closed round', broken: sql`
    select c.id, c.status from graduation_candidates c join graduation_rounds r on r.id = c.round_id
    where r.closed_at is not null and c.status <> 'sudah_diwisuda'` },
  { name: 'sudah_diwisuda outside a closed round', broken: sql`
    select c.id from graduation_candidates c left join graduation_rounds r on r.id = c.round_id
    where c.status = 'sudah_diwisuda' and (r.id is null or r.closed_at is null)` },
  { name: 'Wisuda or Sudah diwisuda without the wisuda fee ticked', broken: sql`
    select id, status from graduation_candidates where status in ('wisuda', 'sudah_diwisuda') and fee_paid_at is null` },
  { name: 'a student who went through a closed round but has no Status alumni', broken: sql`
    select distinct s.nim from graduation_results g join student_profiles p on p.id = g.student_profile_id join students s on s.id = p.student_id
    where p.alumni_status is null` },
  { name: 'a round result that disagrees with the candidate (diwisuda in the results, something else now)', broken: sql`
    select s.nim, c.status from graduation_results g join graduation_candidates c on c.student_profile_id = g.student_profile_id
    join student_profiles p on p.id = c.student_profile_id join students s on s.id = p.student_id where g.outcome = 'sudah_diwisuda' and c.status <> 'sudah_diwisuda'` },
  { name: 'Training without a tempat OJT or a pembimbing', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id where p.study_status = 'training' and (p.ojt_partner_id is null or p.supervisor_id is null)` },
  // A magang is its own record (spec 2026-11-17 §4): Training if and only if one is ongoing (magang_one_ongoing allows
  // at most one), since every way out of Training ends it (Selesai magang, Cuti or Keluar, the laporan akhir)
  { name: 'Training without exactly one ongoing magang, or an ongoing magang on a profile that is not Training', broken: sql`
    select s.nim, p.study_status from student_profiles p join students s on s.id = p.student_id
    where (select count(*) from magang m where m.student_profile_id = p.id and m.ended_as is null) <> (p.study_status = 'training')::int` },
  // Batalkan lulus reopens the magang a laporan ended, so it must be that student's, and still Selesai
  { name: 'a wisuda record whose ended magang is another profile\'s, or not ended as Selesai', broken: sql`
    select c.id from graduation_candidates c join magang m on m.id = c.magang_ended_id
    where m.student_profile_id <> c.student_profile_id or m.ended_as is distinct from 'selesai'` },
  { name: 'a magang without exactly one first place', broken: sql`
    select m.id from magang m where (select count(*) from magang_places pl where pl.magang_id = m.id and pl.since is null) <> 1` },
  // Places are ordered by their own day, so only the first one, which starts on the magang's Mulai, needs this
  { name: 'a magang place after the first that starts on or before its magang\'s Mulai', broken: sql`
    select pl.id from magang_places pl join magang m on m.id = pl.magang_id where pl.since <= m.started_on` },
  { name: 'a magang place that starts after its magang\'s ended_on', broken: sql`
    select pl.id from magang_places pl join magang m on m.id = pl.magang_id where m.ended_on is not null and pl.since > m.ended_on` },
  // The profile's two columns mirror the latest magang and its current place, so the lists can keep reading them
  { name: 'a profile\'s Tempat OJT or pembimbing that differs from its latest magang (or is set with no magang)', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id
    left join lateral (select m.id, m.supervisor_id from magang m where m.student_profile_id = p.id order by m.created_at desc limit 1) m on true
    left join lateral (select pl.partner_id from magang_places pl where pl.magang_id = m.id order by pl.since desc nulls last limit 1) pl on true
    where p.supervisor_id is distinct from m.supervisor_id or p.ojt_partner_id is distinct from pl.partner_id` },
  { name: 'a magang or place date after today or before 2000', broken: sql`
    select m.id from magang m left join magang_places pl on pl.magang_id = m.id
    where greatest(m.started_on, m.ended_on, pl.since) > (now() at time zone 'Asia/Makassar')::date or least(m.started_on, m.ended_on, pl.since) < '2000-01-01'` },
  { name: 'a reason kept on a status that is not Cuti or Keluar', broken: sql`
    select s.nim, p.study_status from student_profiles p join students s on s.id = p.student_id where p.status_reason is not null and p.study_status not in ('cuti', 'keluar')` },
  { name: 'Lulus with no day', broken: sql`select s.nim from student_profiles p join students s on s.id = p.student_id where p.study_status = 'lulus' and p.status_since is null` },
  // A status or alumni status begins on the day staff record it or earlier (the owner, 2026-11-14), and the year 2000
  // floor catches a typo such as 0202; the old release took both, so this also finds what it left behind
  { name: 'a Sejak (status or alumni) after today or before 2000', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id where p.status_since > (now() at time zone 'Asia/Makassar')::date or p.status_since < '2000-01-01'
      or p.alumni_since > (now() at time zone 'Asia/Makassar')::date or p.alumni_since < '2000-01-01'` },
  { name: 'one person with two profiles in In house, Training or Cuti', broken: sql`
    select student_id from student_profiles where study_status in ('in_house', 'training', 'cuti') group by student_id having count(*) > 1` },
  { name: 'Training under a pembimbing who is not an active dosen', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id where p.study_status = 'training' and not exists (
      select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = p.supervisor_id and u.is_active)` },
  { name: 'a class of the term under way, or a later one, held in a kelas the student is not in', needsActiveTerm: true, broken: sql`
    select s.nim from enrollments e join class_offerings o on o.id = e.offering_id join terms t on t.id = o.term_id join student_profiles p on p.id = e.student_profile_id
    join students s on s.id = p.student_id
    where t.academic_year * 2 + (t.kind = 'genap')::int >= (select a.academic_year * 2 + (a.kind = 'genap')::int from terms a where a.is_active)
    and not exists (select 1 from cohort_memberships m where m.student_profile_id = e.student_profile_id and m.cohort_id = o.cohort_id and m.ended_at is null)
    -- Staff may add a student by hand to another kelas's class (a retake): only a hand-add writes enrollment.created, and
    -- it counts as such only when the student was not in that kelas at the time. A class held as a member and kept after
    -- leaving, by hand or by Buat kelas kuliah, is the break this rule is for.
    and not exists (select 1 from audit_logs a where a.action = 'enrollment.created' and a.entity_type = 'enrollment' and a.entity_id = e.id::text
      and not exists (select 1 from cohort_memberships m where m.student_profile_id = e.student_profile_id and m.cohort_id = o.cohort_id
        and m.started_at <= a.created_at and (m.ended_at is null or m.ended_at > a.created_at)))` },
  { name: 'two classes of one course in one term for one student', broken: sql`
    select e.student_profile_id from enrollments e join class_offerings o on o.id = e.offering_id group by e.student_profile_id, o.term_id, o.course_id having count(*) > 1` },
  { name: 'a student in two kelas at once, or in a kelas of another program', broken: sql`
    select s.nim from cohort_memberships m join cohorts c on c.id = m.cohort_id join student_profiles p on p.id = m.student_profile_id join students s on s.id = p.student_id
    where m.ended_at is null
    and (c.jurusan_id <> p.jurusan_id or c.level <> p.level or c.intake_year <> p.intake_year
      or exists (select 1 from cohort_memberships o where o.student_profile_id = m.student_profile_id and o.ended_at is null and o.id <> m.id))` },
  { name: 'a student changed without an audit row', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id where p.updated_at > p.created_at
    and not exists (select 1 from audit_logs a where a.entity_id = p.id::text and a.entity_type = 'student')
    and not exists (select 1 from graduation_candidates c join audit_logs a on a.entity_id = c.id::text where c.student_profile_id = p.id)
    -- Lanjut program closes the earlier entry and writes its audit row on the new one, naming the earlier one
    and not exists (select 1 from audit_logs a where a.action = 'student.continued' and a.before->>'profileId' = p.id::text)` },
  // Lanjut program (the owner, 2026-11-15): a higher program in the same jurusan, from a Lulus entry or one it closes as Naik program
  { name: 'a student with a Total bayar but no Sudah bayar', broken: sql`select id from students where total_fee is not null and paid_amount is null` },
  // Kasir takes a minus, and a negative total would read as lunas (the kasir sync skips such an account)
  { name: 'a negative Total bayar', broken: sql`select id from students where total_fee < 0` },
  { name: 'a Naik program entry that no entry continues from', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id
    where p.study_status = 'naik_program' and not exists (select 1 from student_profiles n where n.previous_profile_id = p.id)` },
  { name: 'an entry continued from one that is not Lulus or Naik program, from another jurusan, or from a level not lower', broken: sql`
    select s.nim, e.study_status as earlier, e.level as from_level, n.level as to_level from student_profiles n join student_profiles e on e.id = n.previous_profile_id
    join students s on s.id = n.student_id
    where e.study_status not in ('lulus', 'naik_program') or e.jurusan_id <> n.jurusan_id or e.level >= n.level or e.student_id <> n.student_id` },
  { name: 'a Naik program entry still in a kelas', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id join cohort_memberships m on m.student_profile_id = p.id
    where p.study_status = 'naik_program' and m.ended_at is null` },
]

export type RuleResult = { name: string; status: 'pass' | 'broken' | 'skipped'; count: number; sample: Record<string, unknown>[] }

export async function checkData(db: DbOrTx, rules: Rule[] = RULES): Promise<RuleResult[]> {
  const [active] = [...(await db.execute(sql`select 1 from terms where is_active`))]
  const results: RuleResult[] = []
  for (const rule of rules) {
    if (rule.needsActiveTerm && !active) {
      results.push({ name: rule.name, status: 'skipped', count: 0, sample: [] })
      continue
    }
    const rows = [...(await db.execute(rule.broken))] as Record<string, unknown>[]
    results.push({ name: rule.name, status: rows.length ? 'broken' : 'pass', count: rows.length, sample: rows.slice(0, 3) })
  }
  return results
}
