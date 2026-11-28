import { sql } from 'drizzle-orm'
import { check, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

// shortcut: code constant, release 1 has no settings screen; move it to a settings table if SPI starts changing it
// SPI's split (2026-11-27), with Bobot Sikap
export const DEFAULT_COURSE_WEIGHTS = { kehadiran: 20, tugas: 10, sikap: 10, praktik: 35, ujian: 25 }

export const courses = pgTable('courses', {
  id: uuid().primaryKey().defaultRandom(),
  code: text().notNull().unique(),
  name: text().notNull(),
  // Added 2026-11-28: `name` is the English one; courses made before it have none until staff fill it in
  nameIndonesian: text(),
  sks: integer().notNull(),
  weightKehadiran: integer().notNull(),
  weightTugas: integer().notNull(),
  // Added 2026-11-27: courses made before it have 0, so their weights still add up to 100
  weightSikap: integer().notNull().default(0),
  weightPraktik: integer().notNull(),
  weightUjian: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('courses_code_format', sql`${t.code} = upper(btrim(${t.code}))`),
  check('courses_sks_range', sql`${t.sks} between 1 and 20`),
  check('courses_weights_range', sql`${t.weightKehadiran} between 0 and 100 and ${t.weightTugas} between 0 and 100 and ${t.weightSikap} between 0 and 100 and ${t.weightPraktik} between 0 and 100 and ${t.weightUjian} between 0 and 100`),
  check('courses_weights_sum_100', sql`${t.weightKehadiran} + ${t.weightTugas} + ${t.weightSikap} + ${t.weightPraktik} + ${t.weightUjian} = 100`),
])
