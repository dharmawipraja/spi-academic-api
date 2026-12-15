import { sql } from 'drizzle-orm'
import { check, integer, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { INTAKE_WAVES } from '../../types.ts'
import { jurusan } from '../jurusan/schema.ts'

export const intakeWaveEnum = pgEnum('intake_wave', INTAKE_WAVES)

// The database still has a level column (NOT NULL DEFAULT 'd3') and the cohorts_jurusan_level_year_wave_label_key unique on it,
// for v1.6.3, which selects whole cohorts rows, after a rollback. The release after the next one drops both (ARCHITECTURE 4),
// so the next pnpm db:generate emits that drop: it needs a rollback-safe line and must not ship in the next release.
export const cohorts = pgTable('cohorts', {
  id: uuid().primaryKey().defaultRandom(),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  intakeYear: integer().notNull(),
  intakeWave: intakeWaveEnum().notNull().default('reguler'),
  label: text().notNull(),
  currentSemester: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // The label is staff's own kelas code, shown as typed, so one code names one kelas (owner, 2026-11-26)
  unique('cohorts_label_key').on(t.label),
  check('cohorts_intake_year_range', sql`${t.intakeYear} between 2000 and 2100`),
  // Same pattern as KelasCode in lib/fields.ts
  check('cohorts_label_code_format', sql`char_length(${t.label}) <= 12 and ${t.label} ~ '^[A-Z0-9]([A-Z0-9-]| (?=[A-Z0-9-]))*$'`),
  check('cohorts_semester_min', sql`${t.currentSemester} >= 1`),
])
