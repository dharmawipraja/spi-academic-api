import { and, desc, eq, exists, gte, isNotNull, isNull, or } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { continuedAsSql } from '../students/classes.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { classOfferings, enrollments, offeringLecturers } from './schema.ts'
import { ClassOffering, ScheduleSlot, offeringViews } from './service.ts'
import { nilaiGraceFrom } from './nilai.ts'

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

// term: the running semester. items: its classes, then those of a closed semester still in the 14 nilai days after Tutup; each
// item's own `term` says which
export const MyTeaching = z.object({ term: TermRef.nullable(), items: z.array(ClassOffering) }).openapi('MyTeaching')
export type MyTeaching = z.infer<typeof MyTeaching>

async function activeTerm() {
  const [t] = await db.select().from(terms).where(eq(terms.isActive, true))
  return t ? { id: t.id, name: termView(t).name } : null
}

export async function myKrs(userId: string): Promise<MyKrs> {
  const term = await activeTerm()
  if (!term) return { term: null, items: [], totalSks: 0 }
  // Classes the student is still in: one left for magang, Cuti, another kelas or program, or taken out, keeps its row but
  // is not this term's KRS. An earlier program's row they still sit in after Lanjut program is (continuedAsSql), as the
  // class list counts it.
  const mine = db.select().from(enrollments).innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId))
    .where(and(eq(enrollments.offeringId, classOfferings.id), eq(students.userId, userId), or(isNull(enrollments.leftAt), isNotNull(continuedAsSql))))
  const offerings = await offeringViews(db, and(eq(classOfferings.termId, term.id), isNull(classOfferings.cancelledAt), exists(mine)))
  const items = offerings
    .map((o) => ({ offeringId: o.id, course: { code: o.course.code, name: o.course.name, sks: o.course.sks }, cohortName: o.cohort.name, lecturers: o.lecturers.map((l) => l.name), slots: o.slots }))
    .sort((a, b) => a.course.code.localeCompare(b.course.code))
  return { term, items, totalSks: items.reduce((n, i) => n + i.course.sks, 0) }
}

/**
 * A dosen's classes: the running semester's, then those of a closed semester still in the 14 nilai days after Tutup, whose nilai
 * they may still write; each item names its semester
 */
export async function myTeaching(userId: string): Promise<MyTeaching> {
  const term = await activeTerm()
  const teaches = db.select().from(offeringLecturers).where(and(eq(offeringLecturers.offeringId, classOfferings.id), eq(offeringLecturers.userId, userId)))
  const inGrace = and(isNotNull(terms.startedAt), gte(terms.closedAt, nilaiGraceFrom()))
  // A Tutup'd active semester only in its nilai days too: past them the dosen can't write its nilai (SAK-73)
  const items = await offeringViews(db, and(or(and(eq(terms.isActive, true), isNull(terms.closedAt)), inGrace), isNull(classOfferings.cancelledAt), exists(teaches)), undefined, [desc(terms.isActive), desc(terms.academicYear), desc(terms.kind)])
  return { term, items }
}
