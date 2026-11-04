import { sql } from 'drizzle-orm'
import { boolean, check, integer, pgEnum, pgTable, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

export const termKindEnum = pgEnum('term_kind', ['ganjil', 'genap'])

export const terms = pgTable('terms', {
  id: uuid().primaryKey().defaultRandom(),
  academicYear: integer().notNull(),
  kind: termKindEnum().notNull(),
  isActive: boolean().notNull().default(false),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('terms_year_range', sql`${t.academicYear} between 2000 and 2100`),
  unique('terms_year_kind').on(t.academicYear, t.kind),
  uniqueIndex('terms_one_active').on(t.isActive).where(sql`${t.isActive}`),
])
