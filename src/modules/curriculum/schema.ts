import { sql } from 'drizzle-orm'
import { check, integer, pgTable, primaryKey, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import { courses } from '../courses/schema.ts'
import { jurusan, levelEnum } from '../jurusan/schema.ts'

export const curriculumPackages = pgTable('curriculum_packages', {
  id: uuid().primaryKey().defaultRandom(),
  jurusanId: uuid().notNull().references(() => jurusan.id, { onDelete: 'restrict' }),
  level: levelEnum().notNull(),
  semester: integer().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('curriculum_packages_jurusan_level_semester_key').on(t.jurusanId, t.level, t.semester),
  check('curriculum_packages_semester_min', sql`${t.semester} >= 1`),
])

export const curriculumPackageCourses = pgTable('curriculum_package_courses', {
  packageId: uuid().notNull().references(() => curriculumPackages.id, { onDelete: 'cascade' }),
  courseId: uuid().notNull().references(() => courses.id, { onDelete: 'restrict' }),
}, (t) => [primaryKey({ columns: [t.packageId, t.courseId] })])

/** Whether the package has a mata kuliah. An emptied one keeps its row for its date (service.ts packagesForSave) and is otherwise no package. */
export const packageFilledSql = sql`exists (select 1 from ${curriculumPackageCourses} where ${curriculumPackageCourses.packageId} = ${curriculumPackages.id})`
