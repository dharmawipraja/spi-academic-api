import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { users } from '../auth/schema.ts'
import { courses } from '../courses/schema.ts'

// Optional: created on the first edit of an employee's NIP or jabatan
export const employeeProfiles = pgTable('employee_profiles', {
  userId: uuid().primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  employeeNumber: text().unique(),
  position: text(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
})

// The mata kuliah a dosen teaches; information only, no class rule reads it
export const employeeCourses = pgTable('employee_courses', {
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  courseId: uuid().notNull().references(() => courses.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.userId, t.courseId] })])
