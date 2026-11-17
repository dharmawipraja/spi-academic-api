import { sql } from 'drizzle-orm'
import { check, date, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { magang } from '../magang/schema.ts'
import { studentProfiles } from '../students/schema.ts'

// calon = in a round (or waiting for one) and not yet set; Belum bayar or Sudah bayar follows from feePaidAt
export const candidateStateEnum = pgEnum('graduation_status', ['calon', 'wisuda', 'tidak_ikut', 'sudah_diwisuda', 'dikeluarkan'])
export type CandidateState = (typeof candidateStateEnum.enumValues)[number]

export const roundOutcomeEnum = pgEnum('graduation_outcome', ['sudah_diwisuda', 'tidak_ikut'])

// A wisuda round (gelombang). One is open at a time; the date and location stay empty (TBA) until staff know them.
export const graduationRounds = pgTable('graduation_rounds', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull().unique(),
  // A WITA calendar date: the round takes new students until the end of this day
  paymentDeadline: date({ mode: 'string' }).notNull(),
  // Shown to students under "Bayar biaya wisuda": amount, bank account
  paymentInstructions: text().notNull(),
  ceremonyAt: timestamp({ withTimezone: true }),
  location: text(),
  closedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('graduation_rounds_one_open').on(sql`(true)`).where(sql`${t.closedAt} is null`),
])

// One per student profile (NIM): the laporan, the fee tick and where the student stands. The fee tick carries over rounds.
export const graduationCandidates = pgTable('graduation_candidates', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().unique().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  // The laporan lives in Google Drive; only what finds it is kept here
  laporanDriveId: text().notNull(),
  laporanName: text().notNull(),
  laporanUploadedAt: timestamp({ withTimezone: true }).notNull(),
  laporanUploadedById: uuid().references(() => users.id, { onDelete: 'set null' }),
  feePaidAt: timestamp({ withTimezone: true }),
  feePaidById: uuid().references(() => users.id, { onDelete: 'set null' }),
  // Null: waiting for the next round (calon), or taken out of wisuda (dikeluarkan)
  roundId: uuid().references(() => graduationRounds.id, { onDelete: 'restrict' }),
  // The round a Keluar wisuda student was taken out of, so Batalkan keluar wisuda puts them back where they were
  removedFromRoundId: uuid().references(() => graduationRounds.id, { onDelete: 'set null' }),
  status: candidateStateEnum().notNull().default('calon'),
  reason: text(),
  // The student's Sejak before the laporan made them Lulus (Training's Mulai, or the In house day of Selesai magang),
  // kept because becoming Lulus overwrites it: Batalkan lulus puts it back
  statusSinceBefore: date({ mode: 'string' }),
  // The ongoing magang the laporan ended as Selesai (a Training student's); Batalkan lulus reopens it
  magangEndedId: uuid().references(() => magang.id, { onDelete: 'set null' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('graduation_candidates_reason', sql`(${t.status} in ('tidak_ikut', 'dikeluarkan')) = (${t.reason} is not null)`),
  // Wisuda is only set once the wisuda fee is ticked, and the tick can't be taken back afterwards
  check('graduation_candidates_wisuda_paid', sql`${t.status} not in ('wisuda', 'sudah_diwisuda') or ${t.feePaidAt} is not null`),
  check('graduation_candidates_round', sql`case
    when ${t.status} in ('wisuda', 'tidak_ikut', 'sudah_diwisuda') then ${t.roundId} is not null
    when ${t.status} = 'dikeluarkan' then ${t.roundId} is null
    else true end`),
  check('graduation_candidates_removed_from', sql`${t.removedFromRoundId} is null or ${t.status} = 'dikeluarkan'`),
])

// What each student ended a closed round as, so the round keeps its history after its students move on
export const graduationResults = pgTable('graduation_results', {
  roundId: uuid().notNull().references(() => graduationRounds.id, { onDelete: 'restrict' }),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  outcome: roundOutcomeEnum().notNull(),
  reason: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.roundId, t.studentProfileId] })])
