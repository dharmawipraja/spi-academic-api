import { sql } from 'drizzle-orm'
import type { SQLWrapper } from 'drizzle-orm'
import { boolean, check, date, index, integer, numeric, pgEnum, pgTable, pgView, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { partners } from '../partners/schema.ts'
import { studentProfiles } from '../students/schema.ts'

// How a magang ended: Kembali (back from the tempat magang) or Berhenti (Cuti or Keluar during it). A move is a new place, not an end.
export const magangEndEnum = pgEnum('magang_end', ['kembali', 'berhenti'])

// The two exams with three graders each (spec 2026-12-05-nilai-tiga-dosen): the ujian laporan magang and D3's tugas akhir
export const examEnum = pgEnum('exam', ['ujian_laporan', 'tugas_akhir'])
export const graderRoleEnum = pgEnum('grader_role', ['pembimbing', 'penguji_1', 'penguji_2'])

// The eight weights of an exam (exam-sql.ts EXAM_WEIGHTS), frozen at its first saved aspect: all null, or all set with
// the pembimbing's three summing to 100 and a penguji's five summing to 100
const weightColumns = () => ({
  weightFormat: integer(),
  weightBimbingan: integer(),
  weightKetepatan: integer(),
  weightPendahuluan: integer(),
  weightTeori: integer(),
  weightPembahasan: integer(),
  weightPresentasi: integer(),
  weightMateri: integer(),
})
type WeightColumns = ReturnType<typeof weightColumns>
const weightsCheck = (name: string, t: { [K in keyof WeightColumns]: SQLWrapper }) => {
  const pembimbing = [t.weightFormat, t.weightBimbingan, t.weightKetepatan]
  const penguji = [t.weightPendahuluan, t.weightTeori, t.weightPembahasan, t.weightPresentasi, t.weightMateri]
  const all = [...pembimbing, ...penguji]
  return check(name, sql`(${sql.join(all.map((c) => sql`${c} is null`), sql` and `)})
    or (${sql.join(all.map((c) => sql`${c} is not null and ${c} between 0 and 100`), sql` and `)}
      and ${sql.join(pembimbing, sql` + `)} = 100 and ${sql.join(penguji, sql` + `)} = 100)`)
}

// One per magang of a program entry. The latest one (latest_magang below) is the student's Tempat magang and dosen
// pembimbing. Mulai is its first place's day, stored there only. A magang is complete once its laporan akhir is in.
export const magang = pgTable('magang', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  supervisorId: uuid().notNull().references(() => users.id, { onDelete: 'restrict' }),
  endedOn: date({ mode: 'string' }),
  endedAs: magangEndEnum(),
  // Made by the Excel import: its first place may have no day, and Urungkan never deletes it (Perbaiki corrects it)
  fromImport: boolean().notNull().default(false),
  // The laporan akhir in Google Drive: only what finds it, and the WITA day it came in (which decides the gelombang and
  // the date checks). laporanReceivedAt is the moment, so Urungkan unggah laporan can tell whether a later status step
  // came after it; the day is that moment's WITA day (src/db/invariants.ts). Replacing the file keeps both.
  laporanDriveId: text(),
  laporanName: text(),
  laporanReceivedOn: date({ mode: 'string' }),
  laporanReceivedAt: timestamp({ withTimezone: true }),
  // The upload of the laporan recorded this magang's Kembali (a Training student's), so Urungkan unggah laporan reopens it
  endedByLaporan: boolean().notNull().default(false),
  // The old single nilai (owner, 2026-11-28): nilai magang and one dosen penguji's nilai ujian laporan magang. Not read or
  // written since the three dosen (spec 2026-12-05-nilai-tiga-dosen, exam_grades below), which removed the nilai magang;
  // dropped in two steps (migrations add only, and this release still selects them in full rows): the next release removes
  // them from this file, the release after drops them. check-data flags any filled in. Columns keep their first names.
  magangScore: numeric({ precision: 5, scale: 2 }),
  magangScoredById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  magangScoredAt: timestamp({ withTimezone: true }),
  ujianLaporanExaminerId: uuid('examiner_id').references(() => users.id, { onDelete: 'restrict' }),
  ujianLaporanScore: numeric('tugas_akhir_score', { precision: 5, scale: 2 }),
  ujianLaporanScoredById: uuid('tugas_akhir_scored_by_id').references(() => users.id, { onDelete: 'restrict' }),
  ujianLaporanScoredAt: timestamp('tugas_akhir_scored_at', { withTimezone: true }),
  // The ujian laporan's weights (exam-sql.ts EXAM_WEIGHTS), frozen at its first saved aspect
  ...weightColumns(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  weightsCheck('magang_weights', t),
  check('magang_end_pair', sql`(${t.endedOn} is null) = (${t.endedAs} is null)`),
  // The year-2000 floor catches a typo such as 0202
  check('magang_ended_floor', sql`${t.endedOn} >= '2000-01-01'`),
  check('magang_laporan_whole', sql`(${t.laporanDriveId} is null) = (${t.laporanName} is null) and (${t.laporanDriveId} is null) = (${t.laporanReceivedOn} is null)
    and (${t.laporanDriveId} is null) = (${t.laporanReceivedAt} is null)`),
  // A laporan finishes a magang its student came back from (Kembali), never one stopped by Cuti or Keluar
  // IS NOT DISTINCT FROM: a running magang's null ended_as must fail the check, not pass it as unknown
  check('magang_laporan_kembali', sql`${t.laporanDriveId} is null or ${t.endedAs} is not distinct from 'kembali'`),
  check('magang_laporan_after_end', sql`${t.laporanReceivedOn} >= ${t.endedOn}`),
  // Only the range here: the rules tying a nilai to the Kembali, the laporan and the penguji live in nilai.ts and
  // src/db/invariants.ts, so a rollback to the release before nilai can still undo a laporan or a Kembali
  check('magang_scores_range', sql`${t.magangScore} between 0 and 100 and ${t.ujianLaporanScore} between 0 and 100`),
  check('magang_ended_by_laporan', sql`not ${t.endedByLaporan} or ${t.laporanDriveId} is not null`),
  // The latest magang of a profile, which latest_magang picks
  index('magang_profile_latest').on(t.studentProfileId, t.createdAt),
  // A dosen's magang as pembimbing (their Nilai page, and the checks before an account is switched off)
  index('magang_supervisor').on(t.supervisorId),
  uniqueIndex('magang_one_ongoing').on(t.studentProfileId).where(sql`${t.endedAs} is null`),
  // For status_periods_magang_fk: a period names only a magang of its own entry
  unique('magang_id_profile').on(t.id, t.studentProfileId),
])

// One per Tempat magang inside a magang: Mulai magang makes the first, Pindah tempat adds one
export const magangPlaces = pgTable('magang_places', {
  id: uuid().primaryKey().defaultRandom(),
  magangId: uuid().notNull().references(() => magang.id, { onDelete: 'cascade' }),
  partnerId: uuid().notNull().references(() => partners.id, { onDelete: 'restrict' }),
  // The day the student started here; null only on the first place of an imported magang (magang_places_one_undated
  // below, and src/db/invariants.ts for the rest)
  startedOn: date({ mode: 'string' }),
  // The dosen who made this place with their own Pindah tempat; null for the first place and for staff's moves
  movedById: uuid().references(() => users.id),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('magang_places_started_floor', sql`${t.startedOn} >= '2000-01-01'`),
  uniqueIndex('magang_places_one_per_day').on(t.magangId, t.startedOn),
  // The unique day above lets NULLs repeat: at most one undated place per magang
  uniqueIndex('magang_places_one_undated').on(t.magangId).where(sql`${t.startedOn} is null`),
])

// D3's tugas akhir (SPI 2026-12-01; the levels with one are PROGRAM_STRUCTURE's, src/types.ts): one per program entry,
// after the magang's ujian laporan. Its document in Google Drive like the laporan (the WITA day it came in decides the
// wisuda gelombang, latest_magang.final_received_on), its own dosen penguji and nilai.
export const tugasAkhir = pgTable('tugas_akhir', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().unique().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  driveId: text(),
  name: text(),
  receivedOn: date({ mode: 'string' }),
  receivedAt: timestamp({ withTimezone: true }),
  examinerId: uuid().references(() => users.id, { onDelete: 'restrict' }),
  score: numeric({ precision: 5, scale: 2 }),
  scoredById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  scoredAt: timestamp({ withTimezone: true }),
  ...weightColumns(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  weightsCheck('tugas_akhir_weights', t),
  check('tugas_akhir_score_range', sql`${t.score} between 0 and 100`),
  check('tugas_akhir_document_whole', sql`(${t.driveId} is null) = (${t.name} is null) and (${t.driveId} is null) = (${t.receivedOn} is null)
    and (${t.driveId} is null) = (${t.receivedAt} is null)`),
  check('tugas_akhir_score_needs_document', sql`${t.score} is null or (${t.driveId} is not null and ${t.examinerId} is not null)`),
])

// One row per grader of an exam: the aspects of their role on SPI's forms (exam-sql.ts), three for the pembimbing and
// five for a penguji, the other role's left null. The pembimbing of an ujian laporan is the magang's supervisor, so it
// names no dosen; every other grader does. Never deleted with its exam.
export const examGrades = pgTable('exam_grades', {
  id: uuid().primaryKey().defaultRandom(),
  exam: examEnum().notNull(),
  magangId: uuid().references(() => magang.id, { onDelete: 'restrict' }),
  tugasAkhirId: uuid().references(() => tugasAkhir.id, { onDelete: 'restrict' }),
  role: graderRoleEnum().notNull(),
  dosenId: uuid().references(() => users.id, { onDelete: 'restrict' }),
  scoreFormat: numeric({ precision: 5, scale: 2 }),
  scoreBimbingan: numeric({ precision: 5, scale: 2 }),
  scoreKetepatan: numeric({ precision: 5, scale: 2 }),
  scorePendahuluan: numeric({ precision: 5, scale: 2 }),
  scoreTeori: numeric({ precision: 5, scale: 2 }),
  scorePembahasan: numeric({ precision: 5, scale: 2 }),
  scorePresentasi: numeric({ precision: 5, scale: 2 }),
  scoreMateri: numeric({ precision: 5, scale: 2 }),
  scoredById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  scoredAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => {
  const pembimbing = [t.scoreFormat, t.scoreBimbingan, t.scoreKetepatan]
  const penguji = [t.scorePendahuluan, t.scoreTeori, t.scorePembahasan, t.scorePresentasi, t.scoreMateri]
  const empty = (cols: SQLWrapper[]) => sql.join(cols.map((c) => sql`${c} is null`), sql` and `)
  return [
    check('exam_grades_target', sql`(${t.exam} = 'ujian_laporan') = (${t.magangId} is not null) and (${t.exam} = 'tugas_akhir') = (${t.tugasAkhirId} is not null)`),
    check('exam_grades_pembimbing_dosen', sql`(${t.dosenId} is null) = (${t.exam} = 'ujian_laporan' and ${t.role} = 'pembimbing')`),
    check('exam_grades_scores_range', sql.join([...pembimbing, ...penguji].map((c) => sql`${c} between 0 and 100`), sql` and `)),
    check('exam_grades_role_aspects', sql`case when ${t.role} = 'pembimbing' then ${empty(penguji)} else ${empty(pembimbing)} end`),
    unique('exam_grades_magang_role').on(t.magangId, t.role),
    unique('exam_grades_tugas_akhir_role').on(t.tugasAkhirId, t.role),
    // A dosen's own grading as penguji (their Nilai page)
    index('exam_grades_dosen').on(t.dosenId),
  ]
})

// One row per program entry with a magang: its latest magang and that magang's current place. An entry with no magang of
// its own takes the one of the entry it continued from (Naik program, previous_profile_id) when both programs have their
// magang in the same semester (carried). The lists, filters, sorts, exports and the dosen's page read Tempat magang and
// dosen pembimbing here; queries join it by name, never as a subquery. Its columns are typed by hand: drizzle's casing
// cache files columns selected from two tables under the view's one name, so a query-builder view returns undefined names
// for whichever table it reads second. New columns go at the end, so the release before keeps reading it.
export const latestMagang = pgView('latest_magang', {
  magangId: uuid().notNull(),
  // The entry the row is for (the later one when carried), not necessarily the magang's own
  studentProfileId: uuid().notNull(),
  supervisorId: uuid().notNull(),
  // The current place: the latest one by its day
  partnerId: uuid().notNull(),
  // The day the student started at the current place
  placeSince: date({ mode: 'string' }),
  // Mulai: the first place's day, null when the import didn't know it (even after a move)
  startedOn: date({ mode: 'string' }),
  endedOn: date({ mode: 'string' }),
  endedAs: magangEndEnum(),
  laporanDriveId: text(),
  laporanName: text(),
  laporanReceivedOn: date({ mode: 'string' }),
  // The magang is the earlier entry's
  carried: boolean().notNull(),
  // The day that decides the wisuda gelombang: the tugas akhir's for a program with one (null until it is in), else the laporan's
  finalReceivedOn: date({ mode: 'string' }),
}).as(sql`select distinct on (o.profile_id) m.id as magang_id, o.profile_id as student_profile_id,
  m.supervisor_id as supervisor_id, pl.partner_id as partner_id, pl.started_on as place_since,
  -- A subquery, not a window over the places: a window keeps a lookup by student_profile_id from reaching inside the
  -- view, so each lookup worked out every student's row first
  (select f.started_on from ${magangPlaces} f where f.magang_id = m.id order by f.started_on asc nulls first limit 1) as started_on,
  m.ended_on as ended_on, m.ended_as as ended_as,
  m.laporan_drive_id as laporan_drive_id, m.laporan_name as laporan_name, m.laporan_received_on as laporan_received_on,
  o.source_id <> o.profile_id as carried,
  -- The levels with a tugas akhir: PROGRAM_STRUCTURE (src/types.ts) and test/latest-magang.test.ts
  case when o.level in ('d3') then ta.received_on else m.laporan_received_on end as final_received_on
  -- student_profiles by name: students/schema.ts imports this file, so its table is not defined yet here
  from (
    select p.id as profile_id, p.id as source_id, p.level from student_profiles p
    union all
    select n.id, n.previous_profile_id, n.level from student_profiles n join student_profiles e on e.id = n.previous_profile_id
    -- (earlier, later) levels sharing a magangSemester: PROGRAM_STRUCTURE (src/types.ts) and test/latest-magang.test.ts
    where (e.level, n.level) in (('d2', 'd3'))
    and not exists (select 1 from ${magang} own where own.student_profile_id = n.id)
  ) o
  join ${magang} m on m.student_profile_id = o.source_id
  join ${magangPlaces} pl on pl.magang_id = m.id
  left join ${tugasAkhir} ta on ta.student_profile_id = o.profile_id
  order by o.profile_id, m.created_at desc, pl.started_on desc nulls last`)
