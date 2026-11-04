import { sql } from 'drizzle-orm'
import { check, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'

export const studentStatusEnum = pgEnum('student_status', ['aktif', 'cuti', 'lulus', 'keluar'])
export type StudentStatus = (typeof studentStatusEnum.enumValues)[number]

export const studentProfiles = pgTable('student_profiles', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id),
  nim: text().notNull().unique(),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  level: levelEnum().notNull(),
  status: studentStatusEnum().notNull().default('aktif'),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('student_profiles_nim_normalized', sql`${t.nim} = upper(btrim(${t.nim}))`),
  check('student_profiles_nim_format', sql`${t.nim} ~ '^[A-Z0-9][A-Z0-9./-]{2,19}$'`),
  uniqueIndex('student_profiles_one_aktif').on(t.userId).where(sql`${t.status} = 'aktif'`),
])

// The row is created when the membership starts, so startedAt doubles as its creation time
export const cohortMemberships = pgTable('cohort_memberships', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'cascade' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp({ withTimezone: true }),
}, (t) => [uniqueIndex('cohort_memberships_one_open').on(t.studentProfileId).where(sql`${t.endedAt} is null`)])
