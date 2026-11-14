import { sql } from 'drizzle-orm'
import { bigint, check, date, integer, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'
import { partners } from '../partners/schema.ts'
import { termKindEnum } from '../terms/schema.ts'

// Status perkuliahan. Lulus is never set by hand: it follows from the laporan akhir (graduation/candidates.ts).
export const studentStatusEnum = pgEnum('study_status', ['in_house', 'training', 'cuti', 'keluar', 'lulus'])
export type StudentStatus = (typeof studentStatusEnum.enumValues)[number]
export const MANUAL_STATUSES = ['in_house', 'training', 'cuti', 'keluar'] as const satisfies readonly StudentStatus[]
// The single list this replaced. Unused since 2026-11-12; kept so the release before keeps working, and dropped
// with the `status` column in a later release (ARCHITECTURE.md, Database). A trigger keeps that column in step
// with the new ones; the trigger, its function and student_profiles_one_current go when the column goes.
export const legacyStudentStatusEnum = pgEnum('student_status', ['in_house', 'training', 'on_board', 'landbase', 'alumni', 'cuti', 'keluar'])
export const alumniStatusEnum = pgEnum('alumni_status', ['alumni', 'landbase', 'on_board'])
export type AlumniStatus = (typeof alumniStatusEnum.enumValues)[number]
export const ALUMNI_STATUS_LABELS: Record<AlumniStatus, string> = { alumni: 'Alumni', landbase: 'Landbase', on_board: 'Onboard' }

export const genderEnum = pgEnum('gender', ['l', 'p'])
export type Gender = (typeof genderEnum.enumValues)[number]

// Statuses where the student is still with SPI; a user may hold one such profile at a time
export const CURRENT_STATUSES: readonly StudentStatus[] = ['in_house', 'training', 'cuti']

export const STUDENT_STATUS_LABELS: Record<StudentStatus, string> = {
  in_house: 'In house',
  training: 'Training',
  cuti: 'Cuti',
  keluar: 'Keluar',
  lulus: 'Lulus',
}
export const GENDER_LABELS: Record<Gender, string> = { l: 'Laki-laki', p: 'Perempuan' }

export const studentProfiles = pgTable('student_profiles', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id),
  // One NIM, one person: profiles of the same user may share it (lanjut program keeps the NIM), another user's may not.
  // Kept by the exclusion constraint student_profiles_nim_one_person, written by hand in migration 0023 (Drizzle has no exclusion constraints).
  nim: text().notNull(),
  // KTP number, typed in by Staf Akademik. One NIK, one person: profiles of the same user may share it (another program),
  // another user's may not. Kept by the exclusion constraint student_profiles_nik_one_person, written by hand in migration 0026.
  nik: text(),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  level: levelEnum().notNull(),
  gender: genderEnum().notNull(),
  intakeYear: integer().notNull(),
  // SPI's own angkatan number (24, 25), typed in by Staf Akademik; not worked out from the tahun masuk
  angkatan: integer(),
  // Unused since 2026-11-11: SPI doesn't need the gelombang. Left in place, nullable, so the release before keeps working;
  // drop it in a later release (ARCHITECTURE.md, Database).
  intakeTerm: termKindEnum(),
  status: studentStatusEnum('study_status').notNull().default('in_house'),
  // Unused since 2026-11-12, replaced by study_status and alumni_status; this release never reads or writes it, a trigger mirrors the new columns into it
  legacyStatus: legacyStudentStatusEnum('status').notNull().default('in_house'),
  statusSince: date({ mode: 'string' }),
  // Why the student is on Cuti or Keluar; only read while the status is one of those two
  statusReason: text(),
  alumniStatus: alumniStatusEnum(),
  alumniSince: date({ mode: 'string' }),
  workplace: text(),
  // Total bayar and Sudah dibayar, typed in from SPI's finance system. The total differs by angkatan and discount.
  // Null means belum diisi: never typed in, which a typed 0 (a full scholarship) must not be mistaken for.
  totalFee: bigint({ mode: 'number' }),
  paidAmount: bigint({ mode: 'number' }),
  // Sisa bayar, worked out by Postgres so it can never disagree with the two above; null while belum diisi
  outstandingBalance: bigint({ mode: 'number' }).generatedAlwaysAs(sql`"total_fee" - "paid_amount"`),
  balanceUpdatedAt: timestamp({ withTimezone: true }),
  balanceUpdatedById: uuid().references(() => users.id, { onDelete: 'set null' }),
  // Tempat OJT as free text, unused since 2026-11-12: it is now one of the partners (ojtPartnerId). Left in place so the
  // release before keeps working; drop it in a later release (ARCHITECTURE.md, Database).
  ojtPlace: text(),
  // Tempat OJT: the partner (mitra) the student trains at
  ojtPartnerId: uuid().references(() => partners.id, { onDelete: 'set null' }),
  // Dosen pembimbing: a user with the dosen role, checked in the service
  supervisorId: uuid().references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('student_profiles_nim_normalized', sql`${t.nim} = upper(btrim(${t.nim}))`),
  check('student_profiles_nim_format', sql`${t.nim} ~ '^[A-Z0-9][A-Z0-9./-]{2,19}$'`),
  check('student_profiles_nik_format', sql`${t.nik} ~ '^[0-9]{16}$'`),
  check('student_profiles_intake_year_range', sql`${t.intakeYear} between 2000 and 2100`),
  check('student_profiles_angkatan_range', sql`${t.angkatan} between 1 and 999`),
  check('student_profiles_paid_min', sql`${t.paidAmount} >= 0`),
  check('student_profiles_paid_within_total', sql`${t.paidAmount} <= ${t.totalFee}`),
  check('student_profiles_paid_needs_total', sql`(${t.totalFee} is null) = (${t.paidAmount} is null)`),
  check('student_profiles_ojt_place_trimmed', sql`${t.ojtPlace} = btrim(${t.ojtPlace}) and ${t.ojtPlace} <> ''`),
  check('student_profiles_status_reason_trimmed', sql`${t.statusReason} = btrim(${t.statusReason}) and ${t.statusReason} <> ''`),
  check('student_profiles_alumni_needs_lulus', sql`${t.alumniStatus} is null or ${t.status} = 'lulus'`),
  check('student_profiles_alumni_since_fits', sql`${t.alumniSince} is null or ${t.alumniStatus} is not null`),
  check('student_profiles_workplace_fits', sql`${t.workplace} is null or (${t.alumniStatus} is not null and ${t.alumniStatus} in ('landbase', 'on_board') and ${t.workplace} = btrim(${t.workplace}) and ${t.workplace} <> '')`),
  // A Status alumni always has its day, and Landbase and Onboard always say where. Named to sort after the checks above:
  // Postgres reports the first failing check by name, and the ones above give the more useful message.
  check('student_profiles_alumni_since_needed', sql`${t.alumniStatus} is null or ${t.alumniSince} is not null`),
  check('student_profiles_workplace_needed', sql`${t.alumniStatus} is null or ${t.alumniStatus} = 'alumni' or ${t.workplace} is not null`),
  // The old index, on the old column, stays for the release before; student_profiles_one_studying replaces it
  uniqueIndex('student_profiles_one_current').on(t.userId).where(sql`${t.legacyStatus} in ('in_house', 'training', 'cuti')`),
  uniqueIndex('student_profiles_one_studying').on(t.userId).where(sql`${t.status} in ('in_house', 'training', 'cuti')`),
  // One record per program (jurusan and level) for a person, unless they left it; Lanjut program and the form check it first
  uniqueIndex('student_profiles_one_per_program').on(t.userId, t.jurusanId, t.level).where(sql`${t.status} <> 'keluar'`),
])

// The row is created when the membership starts, so startedAt doubles as its creation time
export const cohortMemberships = pgTable('cohort_memberships', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'cascade' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp({ withTimezone: true }),
}, (t) => [uniqueIndex('cohort_memberships_one_open').on(t.studentProfileId).where(sql`${t.endedAt} is null`)])
