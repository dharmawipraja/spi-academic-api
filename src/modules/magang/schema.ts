import { sql } from 'drizzle-orm'
import { boolean, check, date, index, numeric, pgEnum, pgTable, pgView, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { partners } from '../partners/schema.ts'
import { studentProfiles } from '../students/schema.ts'

// shortcut: code constant, SPI hasn't said its pass mark (spec §7.5 assumes "lulus minimal C", C from 55); move it to a
// settings table if SPI starts changing it. Here, not in nilai.ts, so the students module can read it without an import cycle
export const NILAI_LULUS = 55

// How a magang ended: Kembali (back from the tempat magang) or Berhenti (Cuti or Keluar during it). A move is a new place, not an end.
export const magangEndEnum = pgEnum('magang_end', ['kembali', 'berhenti'])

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
  // The two nilai on the transkrip (owner, 2026-11-28): nilai magang for this magang, and nilai tugas akhir for its laporan,
  // examined by the dosen penguji. A repeat is a new magang with its own. Staf Akademik enters both; rules in nilai.ts.
  magangScore: numeric({ precision: 5, scale: 2 }),
  magangScoredById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  magangScoredAt: timestamp({ withTimezone: true }),
  examinerId: uuid().references(() => users.id, { onDelete: 'restrict' }),
  tugasAkhirScore: numeric({ precision: 5, scale: 2 }),
  tugasAkhirScoredById: uuid().references(() => users.id, { onDelete: 'restrict' }),
  tugasAkhirScoredAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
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
  check('magang_scores_range', sql`${t.magangScore} between 0 and 100 and ${t.tugasAkhirScore} between 0 and 100`),
  check('magang_ended_by_laporan', sql`not ${t.endedByLaporan} or ${t.laporanDriveId} is not null`),
  // The latest magang of a profile, which latest_magang picks
  index('magang_profile_latest').on(t.studentProfileId, t.createdAt),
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

// One row per program entry with any magang: its latest magang and that magang's current place. The lists, filters,
// sorts, exports and the dosen's page read Tempat magang and dosen pembimbing here; queries join it by name, never as a
// subquery. Its columns are typed by hand: drizzle's casing cache files columns selected from two tables under the
// view's one name, so a query-builder view returns undefined names for whichever table it reads second.
export const latestMagang = pgView('latest_magang', {
  magangId: uuid().notNull(),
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
}).as(sql`select distinct on (${magang.studentProfileId}) ${magang.id} as magang_id, ${magang.studentProfileId} as student_profile_id,
  ${magang.supervisorId} as supervisor_id, ${magangPlaces.partnerId} as partner_id, ${magangPlaces.startedOn} as place_since,
  first_value(${magangPlaces.startedOn}) over (partition by ${magangPlaces.magangId} order by ${magangPlaces.startedOn} asc nulls first) as started_on,
  ${magang.endedOn} as ended_on, ${magang.endedAs} as ended_as,
  ${magang.laporanDriveId} as laporan_drive_id, ${magang.laporanName} as laporan_name, ${magang.laporanReceivedOn} as laporan_received_on
  from ${magang} join ${magangPlaces} on ${magangPlaces.magangId} = ${magang.id}
  order by ${magang.studentProfileId}, ${magang.createdAt} desc, ${magangPlaces.startedOn} desc nulls last`)
