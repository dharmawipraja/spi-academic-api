import { z } from '@hono/zod-openapi'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { IsoDay } from '../../lib/openapi.ts'
import { witaDate } from '../../lib/time.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { continuedAsSql } from '../students/classes.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { MEETING_CHANGES, meetingViews } from './meetings.ts'
import { classOfferings, enrollments } from './schema.ts'

// Beranda mahasiswa (SAK-8): the student's meetings from today up to their next class day, as the Pertemuan list has them

const AheadMeeting = z.object({
    id: z.string(),
    date: IsoDay, startsAt: z.string(), endsAt: z.string(),
    course: z.object({ code: z.string(), name: z.string() }),
    kelas: z.string(),
    room: z.string().nullable(),
    // The dosen of this meeting (a substitute when one teaches it)
    lecturers: z.array(z.string()),
    cancelledReason: z.string().nullable(),
    // What differs from the weekly jadwal; a moved meeting keeps the day it came from
    changes: z.array(z.enum(MEETING_CHANGES)),
    originalDate: IsoDay,
    originalStartsAt: z.string(),
    makeUpReason: z.string().nullable(),
  })

export const MyMeetingsAhead = z.object({
  // Today, in WITA
  today: IsoDay,
  // Every meeting from today up to and including the next class day (the first day after today with a meeting not
  // cancelled), cancelled ones too, whether or not today has a class (SAK-77, owner 2026-12-13); by date and time
  items: z.array(AheadMeeting),
  // The meetings moved off one of those days (originalDate) to another (date): Jadwal still names the day they left (SAK-77)
  movedAway: z.array(AheadMeeting),
}).openapi('MyMeetingsAhead')
export type MyMeetingsAhead = z.infer<typeof MyMeetingsAhead>

/**
 * The signed-in student's meetings ahead, in the classes of the active semester (as the KRS) they are still in, until
 * Tutup semester. A prepared next semester's meetings can still change before Mulai, so they don't count. Scoped by userId only.
 */
export async function myMeetingsAhead(userId: string): Promise<MyMeetingsAhead> {
  const today = witaDate(new Date())
  const rows = await db.selectDistinct({ id: classOfferings.id, code: courses.code, name: courses.name, kelas: cohorts.label })
    .from(enrollments)
    .innerJoin(studentProfiles, eq(studentProfiles.id, enrollments.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(and(eq(students.userId, userId), eq(terms.isActive, true), isNull(terms.closedAt), isNull(classOfferings.cancelledAt), sql`(${enrollments.leftAt} is null or ${continuedAsSql} is not null)`))
    .orderBy(asc(classOfferings.id))
  const views = await meetingViews(db, rows.map((r) => r.id))
  const all = rows.flatMap((o) => (views.get(o.id) ?? []).map((m) => ({
    id: m.id, date: m.date, startsAt: m.startsAt, endsAt: m.endsAt, course: { code: o.code, name: o.name }, kelas: o.kelas,
    room: m.room?.name ?? null, lecturers: m.lecturers.map((l) => l.name), cancelledReason: m.cancelledReason,
    changes: m.changes, originalDate: m.originalDate, originalStartsAt: m.originalStartsAt, makeUpReason: m.makeUpReason,
  })))
  // The next class day: the first after today with a meeting that is held. Without one, today alone
  const last = all.filter((m) => m.date > today && m.cancelledReason === null).map((m) => m.date).sort()[0] ?? today
  const shown = (d: string) => d >= today && d <= last
  const order = (x: { date: string; startsAt: string; course: { code: string } }, y: typeof x) =>
    x.date.localeCompare(y.date) || x.startsAt.localeCompare(y.startsAt) || x.course.code.localeCompare(y.course.code)
  const items = all.filter((m) => shown(m.date)).sort(order)
  const movedAway = all.filter((m) => m.date !== m.originalDate && shown(m.originalDate))
    .sort((x, y) => order({ ...x, date: x.originalDate, startsAt: x.originalStartsAt }, { ...y, date: y.originalDate, startsAt: y.originalStartsAt }))
  return { today, items, movedAway }
}
