import { sql } from 'drizzle-orm'
import { check, integer, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { INTAKE_WAVES } from '../../types.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'

export const intakeWaveEnum = pgEnum('intake_wave', INTAKE_WAVES)

export const cohorts = pgTable('cohorts', {
  id: uuid().primaryKey().defaultRandom(),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  // shortcut: unused since a kelas mixes programs (SPI, 2026-11-27); kept with a default only so the previous release still
  // reads a value after a rollback. Drop it, and the unique key below, in the release after this one.
  level: levelEnum().notNull().default('d3'),
  intakeYear: integer().notNull(),
  intakeWave: intakeWaveEnum().notNull().default('reguler'),
  label: text().notNull(),
  currentSemester: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('cohorts_jurusan_level_year_wave_label_key').on(t.jurusanId, t.level, t.intakeYear, t.intakeWave, t.label),
  // The label is staff's own kelas code, shown as typed, so one code names one kelas (owner, 2026-11-26)
  unique('cohorts_label_key').on(t.label),
  check('cohorts_intake_year_range', sql`${t.intakeYear} between 2000 and 2100`),
  // Same pattern as KelasCode in lib/fields.ts
  check('cohorts_label_code_format', sql`char_length(${t.label}) <= 12 and ${t.label} ~ '^[A-Z0-9]([A-Z0-9-]| (?=[A-Z0-9-]))*$'`),
  check('cohorts_semester_min', sql`${t.currentSemester} >= 1`),
])
