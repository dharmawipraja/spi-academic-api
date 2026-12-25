import { sql } from 'drizzle-orm'
import { boolean, check, date, integer, pgEnum, pgTable, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

export const termKindEnum = pgEnum('term_kind', ['ganjil', 'genap'])
export type TermKind = (typeof termKindEnum.enumValues)[number]

export const terms = pgTable('terms', {
  id: uuid().primaryKey().defaultRandom(),
  academicYear: integer().notNull(),
  kind: termKindEnum().notNull(),
  isActive: boolean().notNull().default(false),
  // WITA days. Required for a new term (the API checks); nullable so the previous release can still make one
  startsOn: date(),
  endsOn: date(),
  // Set by Tutup semester, or by Mulai of a later term for an earlier one it skipped: a closed term's classes and rosters are history and can't be changed
  closedAt: timestamp({ withTimezone: true }),
  // Set by the first Mulai semester and never cleared (Nonaktifkan semester, which could switch a started term off, was removed 2026-11-29): a started term may hold nilai, a term never
  // started holds none (Luluskan counts only started terms, and Lulus drops rows of terms never started)
  startedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('terms_year_range', sql`${t.academicYear} between 2000 and 2100`),
  unique('terms_year_kind').on(t.academicYear, t.kind),
  uniqueIndex('terms_one_active').on(t.isActive).where(sql`${t.isActive}`),
  check('terms_dates_order', sql`${t.endsOn} > ${t.startsOn}`),
])

// Terms in time order in SQL, as termRank (src/types.ts) counts them, for the terms table under the name `t` in the query
export const termRankSql = (t: string) => sql.raw(`(${t}.academic_year * 2 + (${t}.kind = 'genap')::int)`)

// A term has started: Mulai set started_at, or it is active or closed (one the previous release started has no started_at).
// The one test of "started", in SQL over the unaliased terms table and in TS; a started term may hold nilai.
export const termStartedSql = sql`(${terms.startedAt} is not null or ${terms.isActive} or ${terms.closedAt} is not null)`
export const termStarted = (t: { startedAt: Date | null; isActive: boolean; closedAt: Date | null }): boolean => t.startedAt !== null || t.isActive || t.closedAt !== null
