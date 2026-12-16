import { sql } from 'drizzle-orm'
import { bigint, boolean, check, date, foreignKey, index, integer, numeric, pgEnum, pgTable, pgView, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { cohorts, intakeWaveEnum } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'
import { magang } from '../magang/schema.ts'

// Status perkuliahan. Lulus is never set by hand: it follows from the laporan akhir (graduation/candidates.ts). Neither is
// Naik program: an entry closes with it when the student continues to a higher program before Lulus (Lanjut program).
export const studentStatusEnum = pgEnum('study_status', ['in_house', 'training', 'cuti', 'keluar', 'lulus', 'naik_program'])
export type StudentStatus = (typeof studentStatusEnum.enumValues)[number]
export const MANUAL_STATUSES = ['in_house', 'training', 'cuti', 'keluar'] as const satisfies readonly StudentStatus[]
export const alumniStatusEnum = pgEnum('alumni_status', ['alumni', 'landbase', 'on_board'])
export type AlumniStatus = (typeof alumniStatusEnum.enumValues)[number]
export const ALUMNI_STATUS_LABELS: Record<AlumniStatus, string> = { alumni: 'Alumni', landbase: 'Landbase', on_board: 'Onboard' }

export const genderEnum = pgEnum('gender', ['l', 'p'])
export type Gender = (typeof genderEnum.enumValues)[number]

// Statuses where the student is still with SPI; a student may hold one such profile at a time
export const CURRENT_STATUSES: readonly StudentStatus[] = ['in_house', 'training', 'cuti']

export const STUDENT_STATUS_LABELS: Record<StudentStatus, string> = {
  in_house: 'In house',
  // One word for it on screen, Magang (owner, 2026-11-28; SPI may pick another later). The enum value stays training
  training: 'Magang',
  cuti: 'Cuti',
  keluar: 'Keluar',
  lulus: 'Lulus',
  naik_program: 'Naik program',
}
export const GENDER_LABELS: Record<Gender, string> = { l: 'Laki-laki', p: 'Perempuan' }

// One per person who has ever been a student: what belongs to the person, not to one program
export const students = pgTable('students', {
  id: uuid().primaryKey().defaultRandom(),
  // Named by hand: drizzle-kit would name it from the TypeScript key (students_userId_unique)
  userId: uuid().notNull().unique('students_user_id_unique').references(() => users.id),
  // One NIM, one person: every program the student enters keeps it
  nim: text().notNull().unique(),
  // KTP number, typed in by Staf Akademik
  nik: text().unique(),
  gender: genderEnum().notNull(),
  // Required by the API (add, Data diri edit, import) but nullable here: students made before it have none, and the
  // previous release must keep saving students after a rollback. The date is checked up to today in Zod.
  birthPlace: text(),
  birthDate: date({ mode: 'string' }),
  // Alamat, optional for now (SAK-63)
  address: text(),
  // Kontak darurat (SAK-9, SAK-10): someone SPI can reach in an emergency when the student can't be reached, not only a parent
  // or wali. Optional; the three together or none. The student keeps it on their Data diri page.
  emergencyName: text(),
  emergencyRelation: text(),
  emergencyPhone: text(),
  // Total bayar and Sudah dibayar, copied from Kasir SPI by the kasir sync: one account per student, whatever programs they enter.
  // The total differs by angkatan and discount. A null paid_amount means the student is not in kasir; a null total_fee with a
  // paid amount means kasir has no total for them yet (kasir's 0 is stored as null). Either is belum diisi.
  totalFee: bigint({ mode: 'number' }),
  paidAmount: bigint({ mode: 'number' }),
  // Sisa bayar, worked out by Postgres so it can never disagree with the two above; null while belum diisi. Negative when
  // the student paid more than the total, which is lunas.
  outstandingBalance: bigint({ mode: 'number' }).generatedAlwaysAs(sql`"total_fee" - "paid_amount"`),
  // When the kasir sync last changed this student's figures
  balanceUpdatedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('students_nim_normalized', sql`${t.nim} = upper(btrim(${t.nim}))`),
  check('students_nim_format', sql`${t.nim} ~ '^[A-Z0-9][A-Z0-9./-]{2,19}$'`),
  check('students_nik_format', sql`${t.nik} ~ '^[0-9]{16}$'`),
  check('students_birth_place_format', sql`${t.birthPlace} = btrim(${t.birthPlace}) and length(${t.birthPlace}) between 1 and 100`),
  check('students_address_format', sql`${t.address} = btrim(${t.address}) and length(${t.address}) between 1 and 500`),
  check('students_emergency_name_format', sql`${t.emergencyName} = btrim(${t.emergencyName}) and length(${t.emergencyName}) between 1 and 200`),
  check('students_emergency_relation_format', sql`${t.emergencyRelation} = btrim(${t.emergencyRelation}) and length(${t.emergencyRelation}) between 1 and 50`),
  check('students_emergency_phone_format', sql`${t.emergencyPhone} ~ '^([+]62|0)[0-9]{8,13}$'`),
  check('students_emergency_complete', sql`(${t.emergencyName} is null) = (${t.emergencyRelation} is null) and (${t.emergencyName} is null) = (${t.emergencyPhone} is null)`),
  check('students_birth_date_range', sql`${t.birthDate} >= date '1950-01-01'`),
  check('students_paid_min', sql`${t.paidAmount} >= 0`),
  // Kasir takes a minus; one stored here would read as lunas (sisa below 0)
  check('students_total_min', sql`${t.totalFee} >= 0`),
  // Paid null means "not in kasir" only while a total never appears without a paid amount
  check('students_total_needs_paid', sql`${t.totalFee} is null or ${t.paidAmount} is not null`),
])

// One per program the student entered (the program entry)
export const studentProfiles = pgTable('student_profiles', {
  id: uuid().primaryKey().defaultRandom(),
  studentId: uuid().notNull().references(() => students.id),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  level: levelEnum().notNull(),
  intakeYear: integer().notNull(),
  intakeWave: intakeWaveEnum().notNull().default('reguler'),
  // SPI's own angkatan number (24, 25), typed in by Staf Akademik; not worked out from the tahun masuk. Required since
  // 2026-11-15, like the No HP (users_phone_format and the students_phone_required trigger, migration 0031).
  angkatan: integer().notNull(),
  alumniStatus: alumniStatusEnum(),
  alumniSince: date({ mode: 'string' }),
  workplace: text(),
  // The entry this one continued from (Lanjut program); null when the student entered this program fresh.
  // Named by hand: drizzle-kit would name it from the TypeScript key.
  previousProfileId: uuid().unique('student_profiles_previous_profile_id_unique').references((): AnyPgColumn => studentProfiles.id),
  // The lower program a student entered fresh at a higher program came from (Asal); null when none, and always null on a
  // continued entry, whose previous entry says it
  cameFromLevel: levelEnum(),
  // Made by the Excel import: only such an entry may have a first status period with no day (Sejak unknown); the rule is
  // in src/db/invariants.ts, since a check can't read status_periods
  fromImport: boolean().notNull().default(false),
  // The n of the No Sertifikat, taken from app_settings.next_certificate_number at the entry's first transkrip download
  // and kept through an Urungkan lulus (assignCertificateNumber); Tarik kembali nomor clears the highest one. Named by hand: drizzle-kit would name it from the key.
  certificateNumber: integer().unique('student_profiles_certificate_number_unique'),
  // The whole No Sertifikat as first printed (2025/SPI-24/TD3/VIII/2026), so a later download prints the same text even
  // after the angkatan or the Tanggal Kelulusan changes (owner, 2026-12-08)
  certificateLabel: text(),
  // Lunas, dikonfirmasi keuangan (SAK-64, SAK-111): Staf Akademik's tick, after keuangan confirms this entry is paid. It
  // writes no figure and counts only while kasir has no Total bayar for the student (tuitionLunas, words.ts). Per entry,
  // so a D3 continued from a ticked D2 is not lunas by it
  lunasConfirmedAt: timestamp({ withTimezone: true }),
  lunasConfirmedBy: uuid().references(() => users.id),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('student_profiles_intake_year_range', sql`${t.intakeYear} between 2000 and 2100`),
  check('student_profiles_angkatan_range', sql`${t.angkatan} between 1 and 999`),
  check('student_profiles_certificate_number_min', sql`${t.certificateNumber} > 0`),
  check('student_profiles_lunas_confirmed_both', sql`(${t.lunasConfirmedAt} is null) = (${t.lunasConfirmedBy} is null)`),
  // A Status alumni needs a Lulus entry: the trigger student_profiles_alumni_needs_lulus holds it, since it reads status_periods
  check('student_profiles_alumni_since_floor', sql`${t.alumniSince} >= '2000-01-01'`),
  check('student_profiles_alumni_since_fits', sql`${t.alumniSince} is null or ${t.alumniStatus} is not null`),
  check('student_profiles_workplace_fits', sql`${t.workplace} is null or (${t.alumniStatus} is not null and ${t.alumniStatus} in ('landbase', 'on_board') and ${t.workplace} = btrim(${t.workplace}) and ${t.workplace} <> '')`),
  // A Status alumni always has its day, and Landbase and Onboard always say where. Named to sort after the checks above:
  // Postgres reports the first failing check by name, and the ones above give the more useful message.
  check('student_profiles_alumni_since_needed', sql`${t.alumniStatus} is null or ${t.alumniSince} is not null`),
  check('student_profiles_workplace_needed', sql`${t.alumniStatus} is null or ${t.alumniStatus} = 'alumni' or ${t.workplace} is not null`),
  // Named by hand: drizzle-kit would name them from the TypeScript keys
  check('student_profiles_came_from_alone', sql`${t.cameFromLevel} is null or ${t.previousProfileId} is null`),
  check('student_profiles_came_from_lower', sql`${t.cameFromLevel} is null or ${t.cameFromLevel} < ${t.level}`),
  // One entry per program (jurusan and level) for a student, Keluar included: a student who comes back returns on the same entry
  uniqueIndex('student_profiles_one_per_program').on(t.studentId, t.jurusanId, t.level),
  // For status_periods_entry_fk: a period's copied student id is its entry's
  unique('student_profiles_id_student').on(t.id, t.studentId),
])

// The row is created when the membership starts, so startedAt doubles as its creation time
export const cohortMemberships = pgTable('cohort_memberships', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'cascade' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp({ withTimezone: true }),
}, (t) => [
  uniqueIndex('cohort_memberships_one_open').on(t.studentProfileId).where(sql`${t.endedAt} is null`),
  // An entry's kelas history, open or ended (the partial index above holds only the open one)
  index('cohort_memberships_student').on(t.studentProfileId),
  // A kelas's members
  index('cohort_memberships_cohort').on(t.cohortId),
])

// One per status an entry has been in, oldest first by seq; the current one is the entry's status. A new status adds a
// period, and every Urungkan removes the latest one, so nothing keeps a "before" value.
export const statusPeriods = pgTable('status_periods', {
  id: uuid().primaryKey().defaultRandom(),
  // With studentId, must match its entry (status_periods_entry_fk)
  studentProfileId: uuid().notNull(),
  // The entry's student, copied so the database can hold one studying entry per student; never changes
  studentId: uuid().notNull().references(() => students.id),
  // Order within the entry: two changes on one day keep theirs
  seq: integer().notNull(),
  status: studentStatusEnum().notNull(),
  // Null only on an imported entry's first period, whose day nobody knows
  startedOn: date({ mode: 'string' }),
  // Why the student is on Cuti or Keluar
  reason: text(),
  current: boolean().notNull(),
  // The magang whose Mulai began this period, or whose end did (Kembali, Berhenti, or the laporan that made it Lulus):
  // always one of its own entry's (status_periods_magang_fk). The day is stored on both rows; src/db/invariants.ts ties them.
  magangId: uuid(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('status_periods_seq').on(t.studentProfileId, t.seq),
  uniqueIndex('status_periods_one_current').on(t.studentProfileId).where(sql`${t.current}`),
  // A student studies one program at a time
  uniqueIndex('status_periods_one_studying').on(t.studentId).where(sql`${t.current} and ${t.status} in ('in_house', 'training', 'cuti')`),
  // Every period of a student over their entries: the sign-in check reads it on each request (leftSpi, auth/identifier.ts)
  index('status_periods_student').on(t.studentId),
  check('status_periods_reason_needed', sql`(${t.status} in ('cuti', 'keluar')) = (${t.reason} is not null)`),
  check('status_periods_reason_trimmed', sql`${t.reason} = btrim(${t.reason}) and ${t.reason} <> ''`),
  // The year-2000 floor catches a typo such as 0202; "not after today" is in src/db/invariants.ts
  check('status_periods_started_floor', sql`${t.startedOn} >= '2000-01-01'`),
  foreignKey({ name: 'status_periods_entry_fk', columns: [t.studentProfileId, t.studentId], foreignColumns: [studentProfiles.id, studentProfiles.studentId] }).onDelete('restrict'),
  foreignKey({ name: 'status_periods_magang_fk', columns: [t.magangId, t.studentProfileId], foreignColumns: [magang.id, magang.studentProfileId] }),
])

// Each entry's current period: the join every list, filter and summary uses for the status, its Sejak and reason.
// Typed by hand, as latest_magang is.
export const currentPeriods = pgView('current_periods', {
  studentProfileId: uuid().notNull(),
  status: studentStatusEnum().notNull(),
  since: date({ mode: 'string' }),
  reason: text(),
  seq: integer().notNull(),
}).as(sql`select ${statusPeriods.studentProfileId} as student_profile_id, ${statusPeriods.status} as status, ${statusPeriods.startedOn} as since,
  ${statusPeriods.reason} as reason, ${statusPeriods.seq} as seq from ${statusPeriods} where ${statusPeriods.current}`)

// Nilai sebelum sistem (spec 2026-12-06-template-spi §6): a nilai mata kuliah a program entry earned before the app, for the
// transkrip. A kelas kuliah nilai of the chain wins (the import refuses the course); locked by Lulus like other nilai.
export const priorCourseGrades = pgTable('prior_course_grades', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id),
  courseId: uuid().notNull().references(() => courses.id, { onDelete: 'restrict' }),
  semester: integer().notNull(),
  // The course's SKS when saved, like a kelas kuliah's snapshot
  sks: integer().notNull(),
  score: numeric({ precision: 5, scale: 2 }).notNull(),
  createdById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('prior_course_grades_entry_course').on(t.studentProfileId, t.courseId),
  check('prior_course_grades_semester_range', sql`${t.semester} between 1 and 6`),
  check('prior_course_grades_sks_positive', sql`${t.sks} > 0`),
  check('prior_course_grades_score_range', sql`${t.score} between 0 and 100`),
])
