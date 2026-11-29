import { z } from '@hono/zod-openapi'
import { and, asc, count, desc, eq, exists, isNull, lt, not, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { witaDate } from '../../lib/time.ts'
import { jurusan } from '../jurusan/schema.ts'
import { attendanceStatusEnum, classMeetings, classOfferings, meetingAttendance, offeringLecturers, offeringSlots } from '../offerings/schema.ts'
import { currentPeriods, studentProfiles } from '../students/schema.ts'
import { terms } from '../terms/schema.ts'

const Count = z.number().int()
export const Overview = z.object({
  students: z.object({ inHouse: Count, training: Count, cuti: Count }),
  programs: z.array(z.object({ jurusan: z.object({ code: z.string(), name: z.string() }), level: z.enum(['d1', 'd2', 'd3']), inHouse: Count, training: Count, cuti: Count })),
  angkatan: z.array(z.object({ angkatan: Count, masuk: Count, studying: Count, lulus: Count, keluar: Count })),
  keluar: z.object({ year: Count, count: Count }),
  term: z.object({
    academicYear: Count, kind: z.enum(['ganjil', 'genap']), closed: z.boolean(),
    classes: Count, withoutDosen: Count, withoutJadwal: Count,
    meetingsHeld: Count, meetingsWithoutAbsensi: Count,
    absensi: z.object({ hadir: Count, izin: Count, sakit: Count, alpa: Count }),
  }).nullable(),
}).openapi('Overview')
type Overview = z.infer<typeof Overview>

const n = (column: unknown) => sql<number>`count(*) filter (where ${column})`.mapWith(Number)
const studying = sql`${currentPeriods.status} in ('in_house', 'training', 'cuti')`

// Pimpinan's Beranda: numbers only, no names. A person is counted once: under the Angkatan of their first program entry,
// with the status of their latest (a Lanjut program student's earlier entry is Naik program).
export async function getOverview(): Promise<Overview> {
  const today = witaDate(new Date())
  const year = Number(today.slice(0, 4))

  const programs = await db
    .select({
      code: jurusan.code, name: jurusan.name, level: studentProfiles.level,
      inHouse: n(sql`${currentPeriods.status} = 'in_house'`), training: n(sql`${currentPeriods.status} = 'training'`), cuti: n(sql`${currentPeriods.status} = 'cuti'`),
    })
    .from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .where(studying)
    .groupBy(jurusan.code, jurusan.name, studentProfiles.level)
    .orderBy(asc(jurusan.code), asc(studentProfiles.level))

  const first = db.selectDistinctOn([studentProfiles.studentId], { studentId: studentProfiles.studentId, angkatan: studentProfiles.angkatan })
    .from(studentProfiles).orderBy(studentProfiles.studentId, asc(studentProfiles.createdAt), asc(studentProfiles.id)).as('first')
  const last = db.selectDistinctOn([studentProfiles.studentId], { studentId: sql`${studentProfiles.studentId}`.as('last_student_id'), status: currentPeriods.status, since: currentPeriods.since })
    .from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .orderBy(studentProfiles.studentId, desc(studentProfiles.createdAt), desc(studentProfiles.id)).as('last')
  const people = await db
    .select({
      angkatan: first.angkatan,
      masuk: count(),
      studying: n(sql`${last.status} in ('in_house', 'training', 'cuti')`),
      lulus: n(sql`${last.status} = 'lulus'`),
      keluar: n(sql`${last.status} = 'keluar'`),
      keluarThisYear: n(sql`${last.status} = 'keluar' and ${last.since} >= ${`${year}-01-01`}`),
    })
    .from(first).innerJoin(last, eq(last.studentId, first.studentId))
    .groupBy(first.angkatan).orderBy(desc(first.angkatan))

  const sum = (k: 'inHouse' | 'training' | 'cuti') => programs.reduce((s, p) => s + p[k], 0)
  return {
    students: { inHouse: sum('inHouse'), training: sum('training'), cuti: sum('cuti') },
    programs: programs.map(({ code, name, ...p }) => ({ jurusan: { code, name }, ...p })),
    angkatan: people.map(({ keluarThisYear: _, ...a }) => a),
    keluar: { year, count: people.reduce((s, a) => s + a.keluarThisYear, 0) },
    term: await activeTerm(today),
  }
}

async function activeTerm(today: string): Promise<Overview['term']> {
  const [term] = await db.select().from(terms).where(eq(terms.isActive, true))
  if (!term) return null
  const live = and(eq(classOfferings.termId, term.id), isNull(classOfferings.cancelledAt))
  const [classes] = await db
    .select({
      classes: count(),
      withoutDosen: n(not(exists(db.select().from(offeringLecturers).where(eq(offeringLecturers.offeringId, classOfferings.id))))),
      withoutJadwal: n(not(exists(db.select().from(offeringSlots).where(eq(offeringSlots.offeringId, classOfferings.id))))),
    })
    .from(classOfferings).where(live)
  // Held: a meeting before today that wasn't cancelled; today's may not have happened yet
  const [meetings] = await db
    .select({ held: count(), withoutAbsensi: n(not(exists(db.select().from(meetingAttendance).where(eq(meetingAttendance.meetingId, classMeetings.id))))) })
    .from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
    .where(and(live, isNull(classMeetings.cancelledReason), lt(classMeetings.date, today)))
  const rows = await db
    .select({ status: meetingAttendance.status, count: count() })
    .from(meetingAttendance).innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId)).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
    .where(and(live, isNull(classMeetings.cancelledReason)))
    .groupBy(meetingAttendance.status)
  const absensi = Object.fromEntries(attendanceStatusEnum.enumValues.map((s) => [s, rows.find((r) => r.status === s)?.count ?? 0])) as Record<(typeof attendanceStatusEnum.enumValues)[number], number>
  return {
    academicYear: term.academicYear, kind: term.kind, closed: term.closedAt !== null,
    ...classes, meetingsHeld: meetings.held, meetingsWithoutAbsensi: meetings.withoutAbsensi, absensi,
  }
}
