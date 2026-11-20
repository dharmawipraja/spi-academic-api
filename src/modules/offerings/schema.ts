import { sql } from 'drizzle-orm'
import { check, index, integer, pgEnum, pgTable, primaryKey, text, time, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { rooms } from '../rooms/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { studentProfiles } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'

// Why a student is no longer in a class. The row stays, so a re-run or a rejoin can tell, and Phase 5 attendance survives:
// status = left In house mid-term (still listed, marked); moved = changed kelas or program; removed = taken out by hand;
// cancelled = the class was cancelled
export const enrollmentLeftEnum = pgEnum('enrollment_left', ['status', 'moved', 'removed', 'cancelled'])
// How the student came into the class: Buat kelas kuliah, their kelas (new, moved, back In house), or added by hand
export const enrollmentSourceEnum = pgEnum('enrollment_source', ['generated', 'kelas', 'manual'])

export const classOfferings = pgTable('class_offerings', {
  id: uuid().primaryKey().defaultRandom(),
  termId: uuid().notNull().references(() => terms.id, { onDelete: 'restrict' }),
  cohortId: uuid().notNull().references(() => cohorts.id, { onDelete: 'restrict' }),
  courseId: uuid().notNull().references(() => courses.id, { onDelete: 'restrict' }),
  semester: integer().notNull(),
  // The course's SKS when the class was made, so a later edit of the course doesn't rewrite past KRS and IPS. A trigger fills
  // it from the course when an insert leaves it out (the previous release does)
  sks: integer(),
  // A cancelled class stays, so Buat kelas kuliah doesn't make it again; it is gone from every list and KRS
  cancelledAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('class_offerings_term_cohort_course_key').on(t.termId, t.cohortId, t.courseId),
  check('class_offerings_semester_min', sql`${t.semester} >= 1`),
  check('class_offerings_sks_range', sql`${t.sks} between 1 and 20`),
  // One semester number per kelas per term: an exclusion constraint, written by hand in its migration (btree_gist)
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
  // A copy of the room's name, kept in step by a rename (rooms/service.ts), so views read it without a join and the
  // previous release, which writes only this, still works
  room: text(),
  roomId: uuid().references(() => rooms.id, { onDelete: 'restrict' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('offering_slots_day_range', sql`${t.day} between 1 and 7`),
  check('offering_slots_time_order', sql`${t.endsAt} > ${t.startsAt}`),
])

export const enrollments = pgTable('enrollments', {
  id: uuid().primaryKey().defaultRandom(),
  studentProfileId: uuid().notNull().references(() => studentProfiles.id, { onDelete: 'restrict' }),
  offeringId: uuid().notNull().references(() => classOfferings.id, { onDelete: 'cascade' }),
  // Copies of the class's term and course, filled by a trigger, so the database can hold one course per term per student
  termId: uuid().references(() => terms.id, { onDelete: 'restrict' }),
  courseId: uuid().references(() => courses.id, { onDelete: 'restrict' }),
  source: enrollmentSourceEnum().notNull().default('generated'),
  leftAt: timestamp({ withTimezone: true }),
  leftReason: enrollmentLeftEnum(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('enrollments_student_offering_key').on(t.studentProfileId, t.offeringId),
  index('enrollments_offering_idx').on(t.offeringId),
  check('enrollments_left_with_reason', sql`(${t.leftAt} is null) = (${t.leftReason} is null)`),
  // A student holds a course once per term: still in the class, or left In house mid-term and marked on its list
  uniqueIndex('enrollments_one_course_per_term').on(t.studentProfileId, t.termId, t.courseId).where(sql`${t.leftReason} is null or ${t.leftReason} = 'status'`),
])
