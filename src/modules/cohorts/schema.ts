import { sql } from 'drizzle-orm'
import { check, integer, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { INTAKE_WAVES } from '../../types.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'

export const intakeWaveEnum = pgEnum('intake_wave', INTAKE_WAVES)

export const cohorts = pgTable('cohorts', {
  id: uuid().primaryKey().defaultRandom(),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  level: levelEnum().notNull(),
  intakeYear: integer().notNull(),
  intakeWave: intakeWaveEnum().notNull().default('reguler'),
  label: text().notNull(),
  currentSemester: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('cohorts_jurusan_level_year_wave_label_key').on(t.jurusanId, t.level, t.intakeYear, t.intakeWave, t.label),
  check('cohorts_intake_year_range', sql`${t.intakeYear} between 2000 and 2100`),
  check('cohorts_label_format', sql`${t.label} ~ '^[A-Z0-9]{1,3}$'`),
  check('cohorts_semester_min', sql`${t.currentSemester} >= 1`),
])
