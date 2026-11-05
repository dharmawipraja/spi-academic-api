import { sql } from 'drizzle-orm'
import { check, integer, pgTable, primaryKey, text, time, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { studentProfiles } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'

export const classOfferings = pgTable('class_offerings', {
  id: uuid().primaryKey().defaultRandom(),
  termId: uuid().notNull().references(() => terms.id, { onDelete: 'restrict' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  courseId: uuid().notNull().references(() => courses.id, { onDelete: 'restrict' }),
  semester: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('class_offerings_term_cohort_course_key').on(t.termId, t.cohortId, t.courseId),
  check('class_offerings_semester_min', sql`${t.semester} >= 1`),
])

export const offeringLecturers = pgTable('offering_lecturers', {
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'restrict' }),
}, (t) => [primaryKey({ columns: [t.offeringId, t.userId] })])

export const offeringSlots = pgTable('offering_slots', {
  id: uuid().primaryKey().defaultRandom(),
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  day: integer().notNull(),
  startsAt: time().notNull(),
  endsAt: time().notNull(),
  room: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('offering_slots_day_range', sql`${t.day} between 1 and 7`),
  check('offering_slots_time_order', sql`${t.endsAt} > ${t.startsAt}`),
])

export const enrollments = pgTable('enrollments', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [unique('enrollments_student_offering_key').on(t.studentProfileId, t.offeringId)])
