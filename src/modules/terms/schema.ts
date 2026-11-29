import { sql } from 'drizzle-orm'
import { boolean, check, date, integer, pgEnum, pgTable, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

export const termKindEnum = pgEnum('term_kind', ['ganjil', 'genap'])

export const terms = pgTable('terms', {
  id: uuid().primaryKey().defaultRandom(),
  academicYear: integer().notNull(),
  kind: termKindEnum().notNull(),
  isActive: boolean().notNull().default(false),
  // WITA days. Required for a new term (the API checks); nullable so the previous release can still make one
  startsOn: date(),
  endsOn: date(),
  // Set when a later term is activated: a closed term's classes and rosters are history and can't be changed
  closedAt: timestamp({ withTimezone: true }),
  // Set by the first Mulai semester and never cleared (Nonaktifkan leaves it): a started term may hold nilai, a term never
  // started holds none (nilai mata kuliah D13; Luluskan counts only started terms, and Lulus drops rows of terms never started)
  startedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('terms_year_range', sql`${t.academicYear} between 2000 and 2100`),
  unique('terms_year_kind').on(t.academicYear, t.kind),
  uniqueIndex('terms_one_active').on(t.isActive).where(sql`${t.isActive}`),
  check('terms_dates_order', sql`${t.endsOn} > ${t.startsOn}`),
])
