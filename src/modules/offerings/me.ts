import { and, eq, exists, inArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { currentPeriods, studentProfiles, students } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { classOfferings, enrollments, offeringLecturers } from './schema.ts'
import { ClassOffering, STUDYING_STATUSES, ScheduleSlot, offeringViews } from './service.ts'

const TermRef = z.object({ id: z.string(), name: z.string() })

export const MyKrs = z.object({
  term: TermRef.nullable(),
  items: z.array(z.object({
    offeringId: z.string(),
    course: z.object({ code: z.string(), name: z.string(), sks: z.number().int() }),
    cohortName: z.string(),
    lecturers: z.array(z.string()),
    slots: z.array(ScheduleSlot),
  })),
  totalSks: z.number().int(),
}).openapi('MyKrs')
export type MyKrs = z.infer<typeof MyKrs>

export const MyTeaching = z.object({ term: TermRef.nullable(), items: z.array(ClassOffering) }).openapi('MyTeaching')
export type MyTeaching = z.infer<typeof MyTeaching>

async function activeTerm() {
  const [t] = await db.select().from(terms).where(eq(terms.isActive, true))
  return t ? { id: t.id, name: termView(t).name } : null
}

export async function myKrs(userId: string): Promise<MyKrs> {
  const term = await activeTerm()
  if (!term) return { term: null, items: [], totalSks: 0 }
  const mine = db.select().from(enrollments).innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    // Only the program the student is In house in: a finished or paused one keeps its rows but is not this term's KRS
    .where(and(eq(enrollments.offeringId, classOfferings.id), eq(students.userId, userId), inArray(currentPeriods.status, STUDYING_STATUSES)))
  const offerings = await offeringViews(db, and(eq(classOfferings.termId, term.id), exists(mine)))
  const items = offerings
    .map((o) => ({ offeringId: o.id, course: { code: o.course.code, name: o.course.name, sks: o.course.sks }, cohortName: o.cohort.name, lecturers: o.lecturers.map((l) => l.name), slots: o.slots }))
    .sort((a, b) => a.course.code.localeCompare(b.course.code))
  return { term, items, totalSks: items.reduce((n, i) => n + i.course.sks, 0) }
}

export async function myTeaching(userId: string): Promise<MyTeaching> {
  const term = await activeTerm()
  if (!term) return { term: null, items: [] }
  const teaches = db.select().from(offeringLecturers).where(and(eq(offeringLecturers.offeringId, classOfferings.id), eq(offeringLecturers.userId, userId)))
  return { term, items: await offeringViews(db, and(eq(classOfferings.termId, term.id), exists(teaches))) }
}
