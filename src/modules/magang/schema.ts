import { sql } from 'drizzle-orm'
import { check, date, index, pgEnum, pgTable, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { partners } from '../partners/schema.ts'
import { studentProfiles } from '../students/schema.ts'

// How a magang ended: Selesai (back from the hotel) or Berhenti (Cuti or Keluar during it). A move is a new place, not an end.
export const magangEndEnum = pgEnum('magang_end', ['selesai', 'berhenti'])

// One per magang of a program entry. The latest one is mirrored into student_profiles.ojt_partner_id and supervisor_id,
// which only the magang service writes (syncMirror), so the lists, filters and exports read the profile as before.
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
  check('magang_dates_order', sql`${t.startedOn} is null or ${t.endedOn} is null or ${t.endedOn} >= ${t.startedOn}`),
  // The latest magang of a profile, read per row by the list, facets, sorts and syncMirror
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
  uniqueIndex('magang_places_one_first').on(t.magangId).where(sql`${t.since} is null`),
  uniqueIndex('magang_places_one_per_day').on(t.magangId, t.since),
])
