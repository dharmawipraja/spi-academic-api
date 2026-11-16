import { sql } from 'drizzle-orm'
import { bigint, check, date, integer, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { termKindEnum } from '../terms/schema.ts'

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
  training: 'Training',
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
  // Total bayar and Sudah dibayar, copied from Kasir SPI by the kasir sync: one account per student, whatever programs they enter.
  // The total differs by angkatan and discount. A null paid_amount means the student is not in kasir; a null total_fee with a
  // paid amount means kasir has no total for them yet. Either is belum diisi, which a 0 (a full scholarship) must not be mistaken for.
  totalFee: bigint({ mode: 'number' }),
  paidAmount: bigint({ mode: 'number' }),
  // Sisa bayar, worked out by Postgres so it can never disagree with the two above; null while belum diisi. Negative when
  // the student paid more than the total, which is lunas.
  outstandingBalance: bigint({ mode: 'number' }).generatedAlwaysAs(sql`"total_fee" - "paid_amount"`),
  // When the kasir sync last changed this student's figures
  balanceUpdatedAt: timestamp({ withTimezone: true }),
  // No longer written (the sync writes null); kept only so the previous release keeps working. Drop it in a later release (ARCHITECTURE §6).
  balanceUpdatedById: uuid().references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('students_nim_normalized', sql`${t.nim} = upper(btrim(${t.nim}))`),
  check('students_nim_format', sql`${t.nim} ~ '^[A-Z0-9][A-Z0-9./-]{2,19}$'`),
  check('students_nik_format', sql`${t.nik} ~ '^[0-9]{16}$'`),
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
  // SPI's own angkatan number (24, 25), typed in by Staf Akademik; not worked out from the tahun masuk. Required since
  // 2026-11-15, like the No HP (users_phone_format and the students_phone_required trigger, migration 0031).
  angkatan: integer().notNull(),
  // Unused since 2026-11-11: SPI doesn't need the gelombang. Left in place, nullable, so the release before keeps working;
  // drop it in a later release (ARCHITECTURE.md, Database).
  intakeTerm: termKindEnum(),
  status: studentStatusEnum('study_status').notNull().default('in_house'),
  statusSince: date({ mode: 'string' }),
  // Why the student is on Cuti or Keluar; only read while the status is one of those two
  statusReason: text(),
  alumniStatus: alumniStatusEnum(),
  alumniSince: date({ mode: 'string' }),
  workplace: text(),
  // Tempat OJT as free text, unused since 2026-11-12: it is now one of the partners (ojtPartnerId). Left in place so the
  // release before keeps working; drop it in a later release (ARCHITECTURE.md, Database).
  ojtPlace: text(),
  // Tempat OJT: the partner (mitra) the student trains at
  ojtPartnerId: uuid().references(() => partners.id, { onDelete: 'set null' }),
  // Dosen pembimbing: a user with the dosen role, checked in the service
  supervisorId: uuid().references(() => users.id, { onDelete: 'set null' }),
  // The entry this one continued from (Lanjut program); null when the student entered this program fresh.
  // Named by hand: drizzle-kit would name it from the TypeScript key.
  previousProfileId: uuid().unique('student_profiles_previous_profile_id_unique').references((): AnyPgColumn => studentProfiles.id),
  // The lower program a student entered fresh at a higher program came from (Asal); null when none, and always null on a
  // continued entry, whose previous entry says it
  cameFromLevel: levelEnum(),
  // What a Naik program entry was before it closed, so a Lanjut program made by mistake can be undone
  naikFromStatus: studentStatusEnum('naik_from_status'),
  naikFromSince: date({ mode: 'string' }),
  naikFromReason: text(),
  naikFromCohortId: uuid().references(() => cohorts.id, { onDelete: 'set null' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('student_profiles_intake_year_range', sql`${t.intakeYear} between 2000 and 2100`),
  check('student_profiles_angkatan_range', sql`${t.angkatan} between 1 and 999`),
  check('student_profiles_ojt_place_trimmed', sql`${t.ojtPlace} = btrim(${t.ojtPlace}) and ${t.ojtPlace} <> ''`),
  check('student_profiles_status_reason_trimmed', sql`${t.statusReason} = btrim(${t.statusReason}) and ${t.statusReason} <> ''`),
  check('student_profiles_alumni_needs_lulus', sql`${t.alumniStatus} is null or ${t.status} = 'lulus'`),
  check('student_profiles_alumni_since_fits', sql`${t.alumniSince} is null or ${t.alumniStatus} is not null`),
  check('student_profiles_workplace_fits', sql`${t.workplace} is null or (${t.alumniStatus} is not null and ${t.alumniStatus} in ('landbase', 'on_board') and ${t.workplace} = btrim(${t.workplace}) and ${t.workplace} <> '')`),
  // A Status alumni always has its day, and Landbase and Onboard always say where. Named to sort after the checks above:
  // Postgres reports the first failing check by name, and the ones above give the more useful message.
  check('student_profiles_alumni_since_needed', sql`${t.alumniStatus} is null or ${t.alumniSince} is not null`),
  check('student_profiles_workplace_needed', sql`${t.alumniStatus} is null or ${t.alumniStatus} = 'alumni' or ${t.workplace} is not null`),
  // Named by hand: drizzle-kit would name them from the TypeScript keys
  check('student_profiles_came_from_alone', sql`${t.cameFromLevel} is null or ${t.previousProfileId} is null`),
  check('student_profiles_came_from_lower', sql`${t.cameFromLevel} is null or ${t.cameFromLevel} < ${t.level}`),
  // Lanjut program closes only an In house or Cuti entry as Naik program
  check('student_profiles_naik_from_status', sql`${t.naikFromStatus} is null or ${t.naikFromStatus} in ('in_house', 'cuti')`),
  uniqueIndex('student_profiles_one_studying').on(t.studentId).where(sql`${t.status} in ('in_house', 'training', 'cuti')`),
  // One entry per program (jurusan and level) for a student, Keluar included: a student who comes back returns on the same entry
  uniqueIndex('student_profiles_one_per_program').on(t.studentId, t.jurusanId, t.level),
])

// The row is created when the membership starts, so startedAt doubles as its creation time
export const cohortMemberships = pgTable('cohort_memberships', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'cascade' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp({ withTimezone: true }),
}, (t) => [uniqueIndex('cohort_memberships_one_open').on(t.studentProfileId).where(sql`${t.endedAt} is null`)])
