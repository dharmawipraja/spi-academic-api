import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { DbOrTx } from './client.ts'
import { ASPECTS, examAverageSql } from '../modules/magang/exam-sql.ts'
import { courseGapsSql } from '../modules/offerings/nilai-math.ts'
import { earlierEntries, takenBefore } from '../modules/students/classes.ts'
import { LEVELS, hasTugasAkhir } from '../types.ts'

// The levels whose program ends with a tugas akhir (PROGRAM_STRUCTURE), as a SQL list
const TUGAS_AKHIR_LEVELS = sql.join(LEVELS.filter(hasTugasAkhir).map((l) => sql`${l}`), sql`, `)
// An exam_grades row `eg` with any of its aspects filled
const ANY_PART = sql.raw(`coalesce(${ASPECTS.map((a) => `eg.score_${a}`).join(', ')}) is not null`)

// The mahasiswa flow's rules, each a query for the rows that break it: zero rows is a pass. The random walk test checks
// them after every step, and src/scripts/check-data.ts runs them every night on production. A rule that only holds
// while a semester is active is reported as skipped without one, never as a pass.
export type Rule = { name: string; needsActiveTerm?: boolean; broken: SQL }

export const RULES: Rule[] = [
  // Each entry's status history (spec 2026-11-18 §4): the database holds one current period per entry, one studying
  // entry per student, and a period's student and magang being its entry's own; these hold the rest
  { name: 'an entry without exactly one current period', broken: sql`
    select p.id from student_profiles p where (select count(*) from status_periods sp where sp.student_profile_id = p.id and sp.current) <> 1` },
  { name: 'a current period that is not its entry\'s latest', broken: sql`
    select sp.student_profile_id, sp.seq from status_periods sp where sp.current
    and exists (select 1 from status_periods o where o.student_profile_id = sp.student_profile_id and o.seq > sp.seq)` },
  // Only a first period may have no day (the import's unknown Sejak, the next rule); the year-2000 floor is a table check
  { name: 'a period that starts before the one before it, after today, or with no day after the first', broken: sql`
    select student_profile_id, seq, started_on from (
      select sp.student_profile_id, sp.seq, sp.started_on, lag(sp.started_on) over (partition by sp.student_profile_id order by sp.seq) as before from status_periods sp) x
    where started_on < before or started_on > (now() at time zone 'Asia/Makassar')::date or (started_on is null and seq > 1)` },
  // ...and only on an entry the import made (Global Constraints): every row the app creates has a day
  { name: 'an undated first status period on an entry the import did not make', broken: sql`
    select p.id from student_profiles p join status_periods sp on sp.student_profile_id = p.id and sp.seq = 1 where sp.started_on is null and not p.from_import` },
  // A wisuda record ⇔ Lulus (spec 2026-11-18 §9)
  { name: 'Lulus without a wisuda record, or a wisuda record on a student who is not Lulus', broken: sql`
    select s.nim, cp.status from student_profiles p join current_periods cp on cp.student_profile_id = p.id
    left join wisuda_records r on r.student_profile_id = p.id
    join students s on s.id = p.student_id where (cp.status = 'lulus') <> (r.id is not null)` },
  // A No Sertifikat goes to a Lulus entry only (the transkrip download), and every Urungkan of that Lulus refuses while it
  // has one (UNDO_NOMOR_SERTIFIKAT); before that refusal an Urungkan could leave it behind
  { name: 'a No Sertifikat on an entry that is not Lulus', broken: sql`
    select s.nim, p.certificate_number, cp.status from student_profiles p join current_periods cp on cp.student_profile_id = p.id
    join students s on s.id = p.student_id where p.certificate_number is not null and cp.status <> 'lulus'` },
  // Lulus = a complete magang + lunas (spec 2026-11-18 §5): lunas is checked against kasir by the upload and Luluskan at
  // that moment; kasir's copy changes later, so only the laporan can be checked again here
  { name: 'Lulus whose latest magang has no laporan akhir', broken: sql`
    select cp.student_profile_id from current_periods cp left join latest_magang lm on lm.student_profile_id = cp.student_profile_id
    where cp.status = 'lulus' and lm.laporan_drive_id is null` },
  // Lulus also needs its nilai ujian laporan magang passed (owner, 2026-11-28; the average of its three dosen since
  // 2026-12-05), checked by Luluskan. A Lulus the upload made before then (lulus_via 'unggah') had no nilai, so it is left out.
  { name: 'Lulus through Luluskan whose latest magang lacks a passed nilai ujian laporan magang', broken: sql`
    select cp.student_profile_id from current_periods cp join wisuda_records r on r.student_profile_id = cp.student_profile_id
    left join latest_magang lm on lm.student_profile_id = cp.student_profile_id
    where cp.status = 'lulus' and r.lulus_via <> 'unggah' and coalesce(${examAverageSql('ujian_laporan', sql`lm.magang_id`)}, 0) <= 0` },
  // ...and a passed final in every mata kuliah the entry or an earlier one in its chain took (spec 2026-11-29 D9, D14):
  // nilai are locked once Lulus, so none changes under it. A later entry's classes (D2 after D1 Lulus) never count, nor a
  // semester not started yet (it takes no nilai; Lulus drops those rows). A passed nilai sebelum sistem covers an attempt
  // with no final; a 0 still fails (decision 2026-12-12).
  { name: 'Lulus through Luluskan with a mata kuliah whose latest nilai is missing or 0', broken: sql`
    select root as student_profile_id, code from (${courseGapsSql(sql`
      select cp.student_profile_id from current_periods cp join wisuda_records r on r.student_profile_id = cp.student_profile_id
      where cp.status = 'lulus' and r.lulus_via <> 'unggah'`)}) x` },
  // ...and on a program with a tugas akhir (D3), a passed nilai tugas akhir (SPI 2026-12-01; three dosen 2026-12-05)
  { name: 'Lulus through Luluskan on a D3 entry without a passed nilai tugas akhir', broken: sql`
    select cp.student_profile_id from current_periods cp join wisuda_records r on r.student_profile_id = cp.student_profile_id
    join student_profiles p on p.id = cp.student_profile_id left join tugas_akhir ta on ta.student_profile_id = p.id
    where cp.status = 'lulus' and r.lulus_via <> 'unggah' and p.level in (${TUGAS_AKHIR_LEVELS}) and coalesce(${examAverageSql('tugas_akhir', sql`ta.id`)}, 0) <= 0` },
  // A grader's parts need the laporan (which needs Kembali, magang_laporan_kembali) or the tugas akhir document
  { name: 'nilai ujian laporan magang parts on a magang without its laporan akhir', broken: sql`
    select eg.id from exam_grades eg join magang m on m.id = eg.magang_id where m.laporan_drive_id is null and ${ANY_PART}` },
  { name: 'nilai tugas akhir parts on a tugas akhir without its document', broken: sql`
    select eg.id from exam_grades eg join tugas_akhir ta on ta.id = eg.tugas_akhir_id where ta.drive_id is null and ${ANY_PART}` },
  // The ujian laporan pembimbing is the magang's dosen pembimbing, never stored; also a table check
  // (exam_grades_pembimbing_dosen) kept here for the nightly run
  { name: 'an ujian laporan pembimbing row with its own dosen, or another grader without one', broken: sql`
    select id from exam_grades where (dosen_id is null) <> (exam = 'ujian_laporan' and role = 'pembimbing')` },
  // The three graders of one exam are different people (DOSEN_SAMA), the magang's dosen pembimbing included for the ujian laporan
  { name: 'one dosen as two graders of one exam', broken: sql`
    select eg.id from exam_grades eg left join magang m on m.id = eg.magang_id
    where eg.dosen_id = m.supervisor_id or exists (select 1 from exam_grades o where o.id < eg.id and o.dosen_id = eg.dosen_id
      and (o.magang_id = eg.magang_id or o.tugas_akhir_id = eg.tugas_akhir_id))` },
  // A tugas akhir belongs to a program that has one (PROGRAM_STRUCTURE)
  { name: 'a tugas_akhir on an entry whose level has none', broken: sql`
    select ta.id from tugas_akhir ta join student_profiles p on p.id = ta.student_profile_id where p.level not in (${TUGAS_AKHIR_LEVELS})` },
  // The old single nilai columns are never written since 2026-12-05 and are dropped in the next release; production must
  // have none before this release is deployed (deploy/README.md), and a row here after it means an old writer is back
  { name: 'an old single nilai column (magang_score, tugas_akhir_score, examiner_id, tugas_akhir.score) filled in', broken: sql`
    select id from magang where magang_score is not null or tugas_akhir_score is not null or examiner_id is not null
    union all select id from tugas_akhir where examiner_id is not null or score is not null` },
  // Also a table check (magang_laporan_kembali); kept here for the nightly run
  { name: 'a laporan akhir on a magang that did not end Kembali', broken: sql`
    select id from magang where laporan_drive_id is not null and ended_as is distinct from 'kembali'` },
  // The day decides the gelombang and the date checks, the moment decides Urungkan unggah laporan: they must agree
  { name: 'a laporan received on a day that is not the WITA day of the moment it came in', broken: sql`
    select id from magang where laporan_received_on <> (laporan_received_at at time zone 'Asia/Makassar')::date` },
  // The wisuda facts (spec 2026-11-18 §6.1, §9). One open gelombang (graduation_rounds_one_open) and one entry per
  // gelombang (the primary key) already make this hold; kept for the nightly run.
  { name: 'a student with more than one entry in an open gelombang', broken: sql`
    select e.student_profile_id from wisuda_entries e join graduation_rounds g on g.id = e.round_id
    where g.closed_at is null group by e.student_profile_id having count(*) > 1` },
  // Closing records what every entry ended as, and nothing else does
  { name: 'an outcome on an entry of an open gelombang, or none on one of a closed gelombang', broken: sql`
    select e.round_id, e.student_profile_id from wisuda_entries e join graduation_rounds g on g.id = e.round_id
    where (e.outcome is not null) <> (g.closed_at is not null)` },
  { name: 'a Batal wisuda student in the open gelombang', broken: sql`
    select r.id from wisuda_records r join wisuda_entries e on e.student_profile_id = r.student_profile_id
    join graduation_rounds g on g.id = e.round_id where r.batal_at is not null and g.closed_at is null` },
  // Lulus, opening a gelombang, moving its Pendaftaran tutup, Ikutkan wisuda lagi and Urungkan of Batal wisuda all join
  // by the laporan day (spec 2026-11-18 §6.3), D3 by its tugas akhir day (spec 2026-12-01): nobody waits whom the open gelombang would take
  { name: 'a student waiting while the open gelombang takes their laporan day', broken: sql`
    select w.record_id from wisuda_status w join graduation_rounds g on g.closed_at is null
    join latest_magang lm on lm.student_profile_id = w.student_profile_id
    where w.word = 'menunggu' and lm.final_received_on <= g.registration_closes_on` },
  // ...and a waiting Lulus has the day its gelombang is decided by (the laporan's, a D3's tugas akhir's), or Ikutkan wisuda lagi and the gelombang opening stop on it
  { name: 'a waiting Lulus whose final document day is missing', broken: sql`
    select w.record_id from wisuda_status w left join latest_magang lm on lm.student_profile_id = w.student_profile_id
    where w.word = 'menunggu' and lm.final_received_on is null` },
  // Sudah diwisuda (Hadir at any closed gelombang) is final: such a student never joins a gelombang again, and Koreksi kehadiran to Hadir takes them out
  // of the one they joined meanwhile
  { name: 'a Sudah diwisuda student in the open gelombang', broken: sql`
    select record_id from wisuda_status where word = 'sudah_diwisuda' and round_id is not null` },
  // Sudah diwisuda is final, so Batal wisuda never reaches such a student (Batal skips them, and Koreksi to Hadir refuses a Batal one)
  { name: 'a Batal wisuda record with a Hadir entry', broken: sql`
    select r.id from wisuda_records r where r.batal_at is not null
    and exists (select 1 from wisuda_entries e where e.student_profile_id = r.student_profile_id and e.outcome = 'hadir')` },
  // The ceremony's WITA day is on or after Pendaftaran tutup (spec §6.3): the API refuses both orders
  { name: 'a gelombang whose ceremony is before its Pendaftaran tutup', broken: sql`
    select id from graduation_rounds where ceremony_at is not null and (ceremony_at at time zone 'Asia/Makassar')::date < registration_closes_on` },
  // Closing makes Terdaftar Hadir, and Terdaftar needs the tick
  { name: 'Hadir without the wisuda fee ticked', broken: sql`
    select r.id from wisuda_records r join wisuda_entries e on e.student_profile_id = r.student_profile_id where e.outcome = 'hadir' and r.fee_paid_at is null` },
  { name: 'a student who went through a closed round but has no Status alumni', broken: sql`
    select distinct s.nim from wisuda_entries e join graduation_rounds g on g.id = e.round_id and g.closed_at is not null
    join student_profiles p on p.id = e.student_profile_id join students s on s.id = p.student_id
    where p.alumni_status is null` },
  // A magang is its own record (spec 2026-11-18 §5.1): Training if and only if one is running (magang_one_ongoing allows
  // at most one), since every way out of Training ends it (Kembali dari tempat magang, Cuti or Keluar, the laporan akhir)
  { name: 'Training without exactly one ongoing magang, or an ongoing magang on a profile that is not Training', broken: sql`
    select s.nim, cp.status from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id
    where (select count(*) from magang m where m.student_profile_id = p.id and m.ended_as is null) <> (cp.status = 'training')::int` },
  // Two copies of one day, tied by status_periods.magang_id: the Training period Mulai began starts on the magang's first
  // place day, and the period its end began on its end day. IS DISTINCT FROM, so an unknown Sejak matches an unknown Mulai.
  { name: 'a Training period with no magang, or not starting on its magang\'s first place day', broken: sql`
    select sp.id from status_periods sp left join magang m on m.id = sp.magang_id
    where sp.status = 'training' and (m.id is null or sp.started_on is distinct from
      (select pl.started_on from magang_places pl where pl.magang_id = m.id order by pl.started_on nulls first limit 1))` },
  { name: 'a period a magang\'s end began that does not start on that magang\'s end day', broken: sql`
    select sp.id from status_periods sp join magang m on m.id = sp.magang_id where sp.status <> 'training' and sp.started_on is distinct from m.ended_on` },
  { name: 'a magang with no place', broken: sql`select m.id from magang m where not exists (select 1 from magang_places pl where pl.magang_id = m.id)` },
  // Only the import may leave Mulai unknown (Global Constraints): the place it made, the magang's first-made one. The
  // database allows one undated place per magang (magang_places_one_undated); which one, and on which magang, is held here.
  { name: 'a magang place with no day that is not the first place of an imported magang', broken: sql`
    select pl.id from magang_places pl join magang m on m.id = pl.magang_id
    where pl.started_on is null and (not m.from_import or exists (select 1 from magang_places o where o.magang_id = pl.magang_id and (o.created_at, o.id) < (pl.created_at, pl.id)))` },
  { name: 'a magang place that starts after its magang\'s ended_on', broken: sql`
    select pl.id from magang_places pl join magang m on m.id = pl.magang_id where m.ended_on is not null and pl.started_on > m.ended_on` },
  // No overlapping magang (M-18): Mulai magang refuses a start before the latest one ended
  { name: 'a magang that starts before the previous magang of its entry ended', broken: sql`
    select m.id from magang m join magang p on p.student_profile_id = m.student_profile_id and p.created_at < m.created_at
    where p.ended_on is null or (select pl.started_on from magang_places pl where pl.magang_id = m.id order by pl.started_on nulls first limit 1) < p.ended_on` },
  // Pindah tempat skips the place the student is at, and Perbaiki refuses a place equal to its neighbour (TEMPAT_SAMA)
  { name: 'two consecutive places of one magang at the same Tempat magang', broken: sql`
    select id from (select pl.id, pl.partner_id, lag(pl.partner_id) over (partition by pl.magang_id order by pl.started_on nulls first) as before from magang_places pl) p
    where partner_id = before` },
  // The year-2000 floor is a table constraint
  { name: 'a magang, place or laporan date after today', broken: sql`
    select m.id from magang m left join magang_places pl on pl.magang_id = m.id
    where greatest(m.ended_on, pl.started_on, m.laporan_received_on) > (now() at time zone 'Asia/Makassar')::date` },
  // An alumni status begins on the day staff record it or earlier (the owner, 2026-11-14); the year-2000 floor, which
  // catches a typo such as 0202, is a table check (student_profiles_alumni_since_floor)
  { name: 'an alumni Sejak after today', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id
    where p.alumni_since > (now() at time zone 'Asia/Makassar')::date` },
  { name: 'one person with two profiles in In house, Training or Cuti', broken: sql`
    select student_id from status_periods where current and status in ('in_house', 'training', 'cuti') group by student_id having count(*) > 1` },
  // The dosen pembimbing is the running magang's
  { name: 'Training under a pembimbing who is not an active dosen', broken: sql`
    select s.nim from current_periods cp join student_profiles p on p.id = cp.student_profile_id join students s on s.id = p.student_id
    join magang m on m.student_profile_id = p.id and m.ended_as is null
    where cp.status = 'training' and not exists (
      select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = m.supervisor_id and u.is_active)` },
  // A closed (Tutup semester) term is frozen, so the rules below about the term under way leave its rows out
  // A row "in" a class: not left. A hand-added retake may sit in another kelas's class.
  { name: 'a class of the term under way, or a later one, held in a kelas the student is not in', needsActiveTerm: true, broken: sql`
    select s.nim from enrollments e join class_offerings o on o.id = e.offering_id join terms t on t.id = o.term_id join student_profiles p on p.id = e.student_profile_id
    join students s on s.id = p.student_id
    where e.left_at is null and o.cancelled_at is null and t.closed_at is null
    and t.academic_year * 2 + (t.kind = 'genap')::int >= (select a.academic_year * 2 + (a.kind = 'genap')::int from terms a where a.is_active)
    and not exists (select 1 from cohort_memberships m where m.student_profile_id = e.student_profile_id and m.cohort_id = o.cohort_id and m.ended_at is null)
    -- A retake: added by hand (enrollment.created) while the student was not in that kelas. A class held as a member and
    -- kept after leaving, by hand or by Buat kelas kuliah, is the break this rule is for.
    and not exists (select 1 from audit_logs a where a.action = 'enrollment.created' and a.entity_type = 'enrollment' and a.entity_id = e.id::text
      and not exists (select 1 from cohort_memberships m where m.student_profile_id = e.student_profile_id and m.cohort_id = o.cohort_id
        and m.started_at <= a.created_at and (m.ended_at is null or m.ended_at > a.created_at)))` },
  // Kept by enrollments_one_course_per_term too; a row left by a status change still holds the course
  { name: 'two classes of one course in one term for one student', broken: sql`
    select e.student_profile_id from enrollments e join class_offerings o on o.id = e.offering_id where e.left_reason is null or e.left_reason = 'status'
    group by e.student_profile_id, o.term_id, o.course_id having count(*) > 1` },
  // An earlier program's held row is the later one's seat in that class (students/classes.ts earlierEntries), so the later takes none of its own there
  { name: 'a class held by a program and by an earlier program of the same student', broken: sql`
    select e.student_profile_id from enrollments e where (e.left_reason is null or e.left_reason = 'status')
    and exists (select 1 from enrollments x where x.student_profile_id in ${earlierEntries(sql`e.student_profile_id`)}
      and x.offering_id = e.offering_id and (x.left_reason is null or x.left_reason = 'status'))` },
  // Leaving In house marks this term's classes and drops later ones (students/classes.ts followStatus)
  { name: 'a student in a class of the term under way, or a later one, who is not In house', needsActiveTerm: true, broken: sql`
    select s.nim from enrollments e join class_offerings o on o.id = e.offering_id join terms t on t.id = o.term_id
    join current_periods cp on cp.student_profile_id = e.student_profile_id join student_profiles p on p.id = e.student_profile_id join students s on s.id = p.student_id
    where e.left_at is null and cp.status <> 'in_house' and t.closed_at is null
    and t.academic_year * 2 + (t.kind = 'genap')::int >= (select a.academic_year * 2 + (a.kind = 'genap')::int from terms a where a.is_active)` },
  // A new student, a kelas move and a return to In house all join the kelas's classes; taken out by hand still leaves a row
  { name: 'an In house kelas member with no row in any of the kelas\'s classes this term', needsActiveTerm: true, broken: sql`
    select s.nim from cohort_memberships m join current_periods cp on cp.student_profile_id = m.student_profile_id and cp.status = 'in_house'
    join student_profiles p on p.id = m.student_profile_id join students s on s.id = p.student_id
    where m.ended_at is null
    -- A kelas mixes programs: only a class of the member's own program's kurikulum counts (students/classes.ts inOwnKurikulum)
    and exists (select 1 from class_offerings o join terms t on t.id = o.term_id
      join curriculum_packages pk on pk.jurusan_id = p.jurusan_id and pk.level = p.level and pk.semester = o.semester
      join curriculum_package_courses pc on pc.package_id = pk.id and pc.course_id = o.course_id
      where o.cohort_id = m.cohort_id and t.is_active and t.closed_at is null and o.cancelled_at is null
      -- nor one of a course the chain took in an earlier term or has a nilai sebelum sistem of: R6 skips a passed one, and a
      -- nilai changed to 0 or empty later joins no one (a retake is a hand add, 2026-12-02)
      and not ${takenBefore(sql`m.student_profile_id`, sql`o.course_id`, sql`o.term_id`)})
    and not exists (select 1 from enrollments e join class_offerings o on o.id = e.offering_id join terms t on t.id = o.term_id
      where e.student_profile_id = m.student_profile_id and o.cohort_id = m.cohort_id and t.is_active)
    -- A class of the kelas an earlier program holds is the member's seat there, so they take no row of their own (joinClasses);
    -- that row taken out by hand keeps them out too (seatRow)
    and not exists (select 1 from enrollments e join class_offerings k on k.id = e.offering_id and k.cohort_id = m.cohort_id
      join terms t on t.id = e.term_id
      where e.student_profile_id in ${earlierEntries(sql`m.student_profile_id`)} and (e.left_reason is null or e.left_reason in ('status', 'removed')) and t.is_active)` },
  // A dosen is replaced on their classes before being switched off or losing the role (users/service.ts assertNotTeaching)
  { name: 'a class of a term that is not over taught by someone who is not an active dosen', broken: sql`
    select o.id from offering_lecturers l join class_offerings o on o.id = l.offering_id join terms t on t.id = o.term_id
    where t.closed_at is null and o.cancelled_at is null
    and not exists (select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = l.user_id and u.is_active)` },
  // A dosen pengganti on a meeting still to come is held to the same rule (switching off checks future meetings too)
  { name: 'a future meeting taught by someone who is not an active dosen', broken: sql`
    select m.id from meeting_lecturers l join class_meetings m on m.id = l.meeting_id join class_offerings o on o.id = m.offering_id join terms t on t.id = o.term_id
    where t.closed_at is null and o.cancelled_at is null and m.date > (now() at time zone 'Asia/Makassar')::date
    and not exists (select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = l.user_id and u.is_active)` },
  { name: 'a student in two kelas at once, or in a kelas of another jurusan or intake', broken: sql`
    select s.nim from cohort_memberships m join cohorts c on c.id = m.cohort_id join student_profiles p on p.id = m.student_profile_id join students s on s.id = p.student_id
    where m.ended_at is null
    and (c.jurusan_id <> p.jurusan_id or c.intake_year <> p.intake_year or c.intake_wave <> p.intake_wave
      or exists (select 1 from cohort_memberships o where o.student_profile_id = m.student_profile_id and o.ended_at is null and o.id <> m.id))` },
  { name: 'a student changed without an audit row', broken: sql`
    select s.nim from student_profiles p join students s on s.id = p.student_id where p.updated_at > p.created_at
    and not exists (select 1 from audit_logs a where a.entity_id = p.id::text and a.entity_type = 'student')
    and not exists (select 1 from wisuda_records r join audit_logs a on a.entity_id = r.id::text where r.student_profile_id = p.id)
    -- Lanjut program closes the earlier entry and writes its audit row on the new one, naming the earlier one
    and not exists (select 1 from audit_logs a where a.action = 'student.continued' and a.before->>'profileId' = p.id::text)` },
  // Lanjut program (the owner, 2026-11-15): a higher program in the same jurusan, from a Lulus entry or one it closes as Naik program
  { name: 'a student with a Total bayar but no Sudah bayar', broken: sql`select id from students where total_fee is not null and paid_amount is null` },
  // Kasir takes a minus, and a negative total would read as lunas (the kasir sync skips such an account)
  { name: 'a negative Total bayar', broken: sql`select id from students where total_fee < 0` },
  { name: 'a Naik program entry that no entry continues from', broken: sql`
    select s.nim from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id
    where cp.status = 'naik_program' and not exists (select 1 from student_profiles n where n.previous_profile_id = p.id)` },
  { name: 'an entry continued from one that is not Lulus or Naik program, from another jurusan, or from a level not lower', broken: sql`
    select s.nim, ec.status as earlier, e.level as from_level, n.level as to_level from student_profiles n join student_profiles e on e.id = n.previous_profile_id
    join current_periods ec on ec.student_profile_id = e.id join students s on s.id = n.student_id
    where ec.status not in ('lulus', 'naik_program') or e.jurusan_id <> n.jurusan_id or e.level >= n.level or e.student_id <> n.student_id` },
  { name: 'a Naik program entry still in a kelas', broken: sql`
    select s.nim from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id
    join cohort_memberships m on m.student_profile_id = p.id
    where cp.status = 'naik_program' and m.ended_at is null` },
  // Lulus ends the membership (students/classes.ts followStatus)
  { name: 'a Lulus entry still in a kelas', broken: sql`
    select s.nim from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id
    join cohort_memberships m on m.student_profile_id = p.id
    where cp.status = 'lulus' and m.ended_at is null` },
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
