import { sql } from 'drizzle-orm'
import { check, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

// shortcut: code constant, release 1 has no settings screen; move it to a settings table if SPI starts changing it
export const DEFAULT_COURSE_WEIGHTS = { kehadiran: 10, tugas: 20, praktik: 40, ujian: 30 }

export const courses = pgTable('courses', {
  id: uuid().primaryKey().defaultRandom(),
  code: text().notNull().unique(),
  name: text().notNull(),
  sks: integer().notNull(),
  weightKehadiran: integer().notNull(),
  weightTugas: integer().notNull(),
  weightPraktik: integer().notNull(),
  weightUjian: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('courses_code_format', sql`${t.code} = upper(btrim(${t.code}))`),
  check('courses_sks_range', sql`${t.sks} between 1 and 20`),
  check('courses_weights_range', sql`${t.weightKehadiran} between 0 and 100 and ${t.weightTugas} between 0 and 100 and ${t.weightPraktik} between 0 and 100 and ${t.weightUjian} between 0 and 100`),
  check('courses_weights_sum_100', sql`${t.weightKehadiran} + ${t.weightTugas} + ${t.weightPraktik} + ${t.weightUjian} = 100`),
])
