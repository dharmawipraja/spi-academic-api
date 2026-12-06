import { sql } from 'drizzle-orm'
import { check, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { LEVELS } from '../../types.ts'

export const levelEnum = pgEnum('level', LEVELS)

export const jurusan = pgTable('jurusan', {
  id: uuid().primaryKey().defaultRandom(),
  code: text().notNull().unique(),
  name: text().notNull(),
  // The Bidang Studi on the transkrip; the name is used when it is empty
  nameIndonesian: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('jurusan_code_format', sql`${t.code} ~ '^[A-Z]{2,5}$'`),
  check('jurusan_name_indonesian_format', sql`${t.nameIndonesian} = btrim(${t.nameIndonesian}) and length(${t.nameIndonesian}) between 1 and 120`),
])
