import { sql } from 'drizzle-orm'
import { check, date, index, pgEnum, pgTable, pgView, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { partners } from '../partners/schema.ts'
import { studentProfiles } from '../students/schema.ts'

// How a magang ended: Selesai (back from the hotel) or Berhenti (Cuti or Keluar during it). A move is a new place, not an end.
export const magangEndEnum = pgEnum('magang_end', ['selesai', 'berhenti'])

// One per magang of a program entry. The latest one (latest_magang below) is the student's Tempat OJT and pembimbing.
export const magang = pgTable('magang', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  supervisorId: uuid().notNull().references(() => users.id, { onDelete: 'restrict' }),
  // Mulai; null when unknown (an import row without Sejak)
  startedOn: date({ mode: 'string' }),
  endedOn: date({ mode: 'string' }),
  endedAs: magangEndEnum(),
  // The profile's status day before Mulai magang, so Batalkan mulai magang can put it back
  sinceBefore: date({ mode: 'string' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('magang_end_pair', sql`(${t.endedOn} is null) = (${t.endedAs} is null)`),
  // The year-2000 floor catches a typo such as 0202
  check('magang_started_floor', sql`${t.startedOn} >= '2000-01-01'`),
  check('magang_ended_floor', sql`${t.endedOn} >= '2000-01-01'`),
  check('magang_dates_order', sql`${t.startedOn} is null or ${t.endedOn} is null or ${t.endedOn} >= ${t.startedOn}`),
  // The latest magang of a profile, which latest_magang picks
  index('magang_profile_latest').on(t.studentProfileId, t.createdAt),
  uniqueIndex('magang_one_ongoing').on(t.studentProfileId).where(sql`${t.endedAs} is null`),
])

// One per Tempat OJT inside a magang: Pindah tempat adds a row
export const magangPlaces = pgTable('magang_places', {
  id: uuid().primaryKey().defaultRandom(),
  magangId: uuid().notNull().references(() => magang.id, { onDelete: 'cascade' }),
  partnerId: uuid().notNull().references(() => partners.id, { onDelete: 'restrict' }),
  // The day the student moved here; null for the first place, which starts with the magang's Mulai
  since: date({ mode: 'string' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('magang_places_since_floor', sql`${t.since} >= '2000-01-01'`),
  uniqueIndex('magang_places_one_first').on(t.magangId).where(sql`${t.since} is null`),
  uniqueIndex('magang_places_one_per_day').on(t.magangId, t.since),
])

// One row per program entry with any magang: its latest magang and that magang's current place. The lists, filters,
// sorts, exports and the dosen's page read Tempat OJT and pembimbing here; queries join it by name, never as a subquery.
// Its columns are typed by hand: drizzle's casing cache files columns selected from two tables under the view's one
// name, so a query-builder view returns undefined names for whichever table it reads second.
export const latestMagang = pgView('latest_magang', {
  magangId: uuid().notNull(),
  studentProfileId: uuid().notNull(),
  supervisorId: uuid().notNull(),
  // The current place: the latest one by its day
  partnerId: uuid().notNull(),
  // The day the student moved to the current place, or Mulai for the first
  placeSince: date({ mode: 'string' }),
  startedOn: date({ mode: 'string' }),
  endedOn: date({ mode: 'string' }),
  endedAs: magangEndEnum(),
}).as(sql`select distinct on (${magang.studentProfileId}) ${magang.id} as magang_id, ${magang.studentProfileId} as student_profile_id,
  ${magang.supervisorId} as supervisor_id, ${magangPlaces.partnerId} as partner_id, coalesce(${magangPlaces.since}, ${magang.startedOn}) as place_since,
  ${magang.startedOn} as started_on, ${magang.endedOn} as ended_on, ${magang.endedAs} as ended_as
  from ${magang} join ${magangPlaces} on ${magangPlaces.magangId} = ${magang.id}
  order by ${magang.studentProfileId}, ${magang.createdAt} desc, ${magangPlaces.since} desc nulls last`)
