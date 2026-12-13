import { z } from '@hono/zod-openapi'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { IsoDay } from '../../lib/openapi.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { continuedAsSql, continuedSpansSql } from '../students/classes.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'
import { termView } from '../terms/service.ts'
import { AttendanceStatusSchema, attendanceSummary } from './attendance.ts'
import { listedOn, meetingHappened, meetingViews } from './meetings.ts'
import { classMeetings, classOfferings, enrollments, meetingAttendance, offeringLecturers } from './schema.ts'

// Absensi saya (SAK-7): a student's own absensi per mata kuliah. A record only: nothing is calculated from it.

const TermRef = z.object({ id: z.string(), name: z.string() })
const Counts = z.object({ hadir: z.number().int(), izin: z.number().int(), sakit: z.number().int(), alpa: z.number().int(), empty: z.number().int() })
type Counts = z.infer<typeof Counts>

export const MyAbsensi = z.object({
  // The semester shown, and those the student can switch to (where they had classes), newest first
  term: TermRef.nullable(),
  terms: z.array(TermRef),
  items: z.array(z.object({
    offeringId: z.string(),
    course: z.object({ code: z.string(), name: z.string() }),
    // The kelas the class belongs to, so two classes of one mata kuliah (moved mid-semester) can be told apart
    kelas: z.string(),
    // The kelas kuliah's dosen, to ask when an entry looks wrong
    lecturers: z.array(z.string()),
    // As the dosen's Rekap absensi counts the student; empty: held meetings with no status for them yet
    counts: Counts,
    // Those that have happened (meetingHappened), newest first: those the student was on, or has a status on
    meetings: z.array(z.object({
      id: z.string(),
      // Pertemuan ke-N, as on the dosen's list; null when cancelled
      number: z.number().int().nullable(),
      date: IsoDay, startsAt: z.string(), endsAt: z.string(),
      status: AttendanceStatusSchema.nullable(),
      cancelled: z.boolean(),
      materi: z.string().nullable(),
    })),
  })),
}).openapi('MyAbsensi')
export type MyAbsensi = z.infer<typeof MyAbsensi>

const ZERO: Counts = { hadir: 0, izin: 0, sakit: 0, alpa: 0, empty: 0 }
const add = (t: Counts, c: Counts): Counts => ({ hadir: t.hadir + c.hadir, izin: t.izin + c.izin, sakit: t.sakit + c.sakit, alpa: t.alpa + c.alpa, empty: t.empty + c.empty })

/**
 * The signed-in student's absensi for one semester: termId when it is one of theirs, else the active one, else their newest
 * started one, else their newest. Scoped by userId only. A class shows when they are still in it (as the KRS counts) or
 * were on a meeting that has happened or have a status in it; a semester is offered when one of its classes shows.
 */
export async function myAbsensi(userId: string, termId?: string): Promise<MyAbsensi> {
  // Every program entry of the student (D1 then D2 are two), so a class sat in on either counts
  const ids = (await db.select({ id: studentProfiles.id }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(students.userId, userId))).map((p) => p.id)
  if (!ids.length) return { term: null, terms: [], items: [] }
  // A cancelled kelas kuliah is nobody's absensi
  const live = isNull(classOfferings.cancelledAt)
  const [rows, marks] = await Promise.all([
    db.select({ offeringId: enrollments.offeringId, source: enrollments.source, createdAt: enrollments.createdAt, leftAt: enrollments.leftAt, continuedSpans: continuedSpansSql,
      stillIn: sql<boolean>`(${enrollments.leftAt} is null or ${continuedAsSql} is not null)` })
      .from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(and(live, inArray(enrollments.studentProfileId, ids))),
    db.select({ meetingId: meetingAttendance.meetingId, offeringId: classMeetings.offeringId, status: meetingAttendance.status })
      .from(meetingAttendance).innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId)).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
      .where(and(live, inArray(meetingAttendance.studentProfileId, ids))),
  ])
  const offeringIds = [...new Set([...rows.map((r) => r.offeringId), ...marks.map((m) => m.offeringId)])]
  if (!offeringIds.length) return { term: null, terms: [], items: [] }
  const [views, info] = await Promise.all([
    meetingViews(db, offeringIds),
    db.select({ id: classOfferings.id, termId: classOfferings.termId, code: courses.code, name: courses.name, kelas: cohorts.label, term: terms })
      .from(classOfferings).innerJoin(courses, eq(courses.id, classOfferings.courseId)).innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).innerJoin(terms, eq(terms.id, classOfferings.termId))
      .where(inArray(classOfferings.id, offeringIds)),
  ])
  const statusOf = new Map(marks.map((m) => [m.meetingId, m.status]))
  // Each class the student can see, with the meetings they were on that have happened (meetingHappened), newest first
  const visible = info.flatMap((o) => {
    const own = rows.filter((r) => r.offeringId === o.id)
    const meetings = (views.get(o.id) ?? []).filter((m) => meetingHappened(m, statusOf.has(m.id) || !!m.attendance?.filled, o.term.closedAt) && (statusOf.has(m.id) || own.some((r) => listedOn(r, m.date, o.term.startsOn)))).reverse()
    const stillIn = own.some((r) => r.stillIn)
    // Taken out before any meeting, and not in it now: not theirs to see
    return meetings.length || stillIn ? [{ ...o, meetings, stillIn }] : []
  })
  const mine = [...new Map(visible.map((o) => [o.term.id, o.term])).values()]
    .sort((x, y) => y.academicYear - x.academicYear || (x.kind === y.kind ? 0 : x.kind === 'genap' ? -1 : 1))
  const term = mine.find((t) => t.id === termId) ?? mine.find((t) => t.isActive) ?? mine.find((t) => t.startedAt !== null) ?? mine[0]
  if (!term) return { term: null, terms: [], items: [] }
  const shown = visible.filter((o) => o.term.id === term.id)
  const [materi, dosen] = await Promise.all([
    db.select({ id: classMeetings.id, materi: classMeetings.materi }).from(classMeetings).where(inArray(classMeetings.offeringId, shown.map((o) => o.id))),
    db.select({ offeringId: offeringLecturers.offeringId, name: users.name }).from(offeringLecturers).innerJoin(users, eq(users.id, offeringLecturers.userId))
      .where(inArray(offeringLecturers.offeringId, shown.map((o) => o.id))).orderBy(asc(users.name)),
  ])
  const materiOf = new Map(materi.map((m) => [m.id, m.materi]))
  const items = await Promise.all(shown.map(async (o) => ({
    offeringId: o.id, course: { code: o.code, name: o.name }, kelas: o.kelas,
    lecturers: dosen.filter((d) => d.offeringId === o.id).map((d) => d.name),
    // The dosen's Rekap absensi, summed over the student's program entries
    counts: (await attendanceSummary(o.id)).filter((r) => ids.includes(r.studentProfileId)).reduce<Counts>(add, ZERO),
    meetings: o.meetings.map((m) => ({ id: m.id, number: m.number, date: m.date, startsAt: m.startsAt, endsAt: m.endsAt, status: statusOf.get(m.id) ?? null, cancelled: m.cancelledReason !== null, materi: materiOf.get(m.id) ?? null })),
    stillIn: o.stillIn,
  })))
  // By mata kuliah; a mata kuliah in two kelas (moved mid-semester): the one they are in first
  items.sort((x, y) => x.course.code.localeCompare(y.course.code) || Number(y.stillIn) - Number(x.stillIn) || x.kelas.localeCompare(y.kelas))
  return { term: ref(term), terms: mine.map(ref), items: items.map(({ stillIn: _, ...i }) => i) }
}

const ref = (t: typeof terms.$inferSelect) => ({ id: t.id, name: termView(t).name })
