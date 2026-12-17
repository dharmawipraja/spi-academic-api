import { z } from '@hono/zod-openapi'
import { IsoInstant } from '../../lib/openapi.ts'
import { and, asc, count, desc, eq, exists, isNull, lt, not, sql } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { witaDate } from '../../lib/time.ts'
import { graduationRounds, wisudaStatus } from '../graduation/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { finalScoreSql } from '../offerings/nilai-math.ts'
import { meetingViews } from '../offerings/meetings.ts'
import { attendanceStatusEnum, classMeetings, classOfferings, enrollments, meetingAttendance, offeringLecturers, offeringSlots } from '../offerings/schema.ts'
import { partners } from '../partners/schema.ts'
import { heldRow } from '../students/classes.ts'
import { longMagang, runningMagang } from '../students/filter.ts'
import { currentPeriods, studentProfiles } from '../students/schema.ts'
import { termKindEnum, terms } from '../terms/schema.ts'
import { firstRow } from '../../lib/rows.ts'

const Count = z.number().int()
export const Overview = z.object({
  students: z.object({ inHouse: Count, training: Count, cuti: Count }),
  programs: z.array(z.object({ jurusan: z.object({ code: z.string(), name: z.string() }), level: z.enum(['d1', 'd2', 'd3']), inHouse: Count, training: Count, cuti: Count })),
  angkatan: z.array(z.object({ angkatan: Count, masuk: Count, studying: Count, lulus: Count, keluar: Count })),
  keluar: z.object({ year: Count, count: Count }),
  term: z.object({
    academicYear: Count, kind: z.enum(termKindEnum.enumValues), closed: z.boolean(),
    classes: Count, withoutDosen: Count, withoutJadwal: Count,
    meetingsHeld: Count, meetingsWithoutAbsensi: Count,
    absensi: z.object({ hadir: Count, izin: Count, sakit: Count, alpa: Count }),
    // Rows still on a class list; scored: with a final nilai; failed: a final of 0 (a pass is above 0)
    nilai: z.object({ classesComplete: Count, rows: Count, rowsScored: Count, rowsFailed: Count }),
  }).nullable(),
  magang: z.object({ running: Count, overSixMonths: Count, partners: z.array(z.object({ name: z.string(), count: Count })) }),
  lulus: z.object({ year: Count, count: Count }),
  wisuda: z.object({ name: z.string(), ceremonyAt: IsoInstant.nullable(), joined: Count, terdaftar: Count }).nullable(),
  alumni: z.object({ onBoard: Count, landbase: Count, alumni: Count, belumDiisi: Count }),
}).openapi('Overview')
type Overview = z.infer<typeof Overview>

const n = (column: unknown) => sql<number>`count(*) filter (where ${column})`.mapWith(Number)
const studying = sql`${currentPeriods.status} in ('in_house', 'training', 'cuti')`

// Pimpinan's Beranda: numbers only, no names. A person is counted once: under the Angkatan of their first program entry,
// with the status of their latest (a Lanjut program student's earlier entry is Naik program).
export async function getOverview(): Promise<Overview> {
  const today = witaDate(new Date())
  const year = Number(today.slice(0, 4))

  const programsQuery = db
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
  const peopleQuery = db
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

  // The sections read nothing of each other, so they run at once (endpoint timings, 2026-12-17)
  const [programs, people, term, magang, done] = await Promise.all([programsQuery, peopleQuery, activeTerm(today), magangNow(), finished(year)])
  const sum = (k: 'inHouse' | 'training' | 'cuti') => programs.reduce((s, p) => s + p[k], 0)
  return {
    students: { inHouse: sum('inHouse'), training: sum('training'), cuti: sum('cuti') },
    programs: programs.map(({ code, name, ...p }) => ({ jurusan: { code, name }, ...p })),
    angkatan: people.map(({ keluarThisYear: _, ...a }) => a),
    keluar: { year, count: people.reduce((s, a) => s + a.keluarThisYear, 0) },
    term,
    magang,
    ...done,
  }
}

// Running magang, the same as the Magang list's Sedang magang; over six months reads the list's lama6 rule. Top 5 places.
async function magangNow(): Promise<Overview['magang']> {
  const onMagang = and(eq(currentPeriods.status, 'training'), runningMagang)
  const from = () => db.select({ count: count() }).from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
  const running = firstRow(await from().where(onMagang))
  const long = firstRow(await from().where(and(onMagang, longMagang)))
  const places = await db.select({ name: partners.name, count: count() }).from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
    .innerJoin(partners, eq(partners.id, latestMagang.partnerId))
    .where(onMagang).groupBy(partners.name).orderBy(desc(count()), asc(partners.name)).limit(5)
  return { running: running.count, overSixMonths: long.count, partners: places }
}

// Lulus this WITA year, the open wisuda gelombang, and Status alumni across every Lulus entry
async function finished(year: number): Promise<Pick<Overview, 'lulus' | 'wisuda' | 'alumni'>> {
  const lulus = eq(currentPeriods.status, 'lulus')
  // An aggregate without group by: always one row
  const graduates = firstRow(await db
    .select({
      thisYear: n(sql`${currentPeriods.since} >= ${`${year}-01-01`}`),
      onBoard: n(sql`${studentProfiles.alumniStatus} = 'on_board'`), landbase: n(sql`${studentProfiles.alumniStatus} = 'landbase'`),
      alumni: n(sql`${studentProfiles.alumniStatus} = 'alumni'`), belumDiisi: n(sql`${studentProfiles.alumniStatus} is null`),
    })
    .from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).where(lulus))
  const [round] = await db.select().from(graduationRounds).where(isNull(graduationRounds.closedAt))
  const [entries] = round
    ? await db.select({ joined: count(), terdaftar: n(sql`${wisudaStatus.word} = 'terdaftar'`) }).from(wisudaStatus).where(eq(wisudaStatus.roundId, round.id))
    : [undefined]
  const { thisYear, ...alumni } = graduates
  return {
    lulus: { year, count: thisYear },
    wisuda: round && entries ? { name: round.name, ceremonyAt: round.ceremonyAt?.toISOString() ?? null, ...entries } : null,
    alumni,
  }
}

async function activeTerm(today: string): Promise<Overview['term']> {
  const [term] = await db.select().from(terms).where(eq(terms.isActive, true))
  if (!term) return null
  const live = and(eq(classOfferings.termId, term.id), isNull(classOfferings.cancelledAt))
  // Four reads of their own, at once (endpoint timings, 2026-12-17)
  const [classRows, held, rows, nilaiRows] = await Promise.all([
    db
      .select({
        classes: count(),
        withoutDosen: n(not(exists(db.select().from(offeringLecturers).where(eq(offeringLecturers.offeringId, classOfferings.id))))),
        withoutJadwal: n(not(exists(db.select().from(offeringSlots).where(eq(offeringSlots.offeringId, classOfferings.id))))),
      })
      .from(classOfferings).where(live),
    // Held: a meeting before today that wasn't cancelled; today's may not have happened yet
    db
      .select({ id: classMeetings.id, offeringId: classMeetings.offeringId, filled: exists(db.select().from(meetingAttendance).where(eq(meetingAttendance.meetingId, classMeetings.id))) })
      .from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
      .where(and(live, isNull(classMeetings.cancelledReason), lt(classMeetings.date, today))),
    db
      .select({ status: meetingAttendance.status, count: count() })
      .from(meetingAttendance).innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId)).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
      .where(and(live, isNull(classMeetings.cancelledReason)))
      .groupBy(meetingAttendance.status),
    // Per class: its rows, how many have a final nilai and how many of those failed; complete is every row with one
    db
      .select({ rows: count(), scored: sql<number>`count(${finalScoreSql})`.mapWith(Number), failed: n(sql`${finalScoreSql} <= 0`) })
      .from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
      .where(and(live, heldRow)).groupBy(enrollments.offeringId),
  ])
  const classes = firstRow(classRows)
  // Without absensi only where somebody is on its list, as Beranda dosen asks for it: a meeting nobody was listed for
  // has no absensi to fill (SAK-101)
  const empty = held.filter((m) => !m.filled)
  const views = empty.length ? await meetingViews(db, [...new Set(empty.map((m) => m.offeringId))]) : new Map()
  const listed = new Set([...views.values()].flat().filter((m) => (m.attendance?.listed ?? 0) > 0).map((m) => m.id))
  const meetings = { held: held.length, withoutAbsensi: empty.filter((m) => listed.has(m.id)).length }
  // A class with nobody on its list has no nilai missing: complete, as the staff recap counts it (SAK-101)
  const nilai = nilaiRows.reduce((t, c) => ({ classesComplete: t.classesComplete + (c.scored === c.rows ? 1 : 0), rows: t.rows + c.rows, rowsScored: t.rowsScored + c.scored, rowsFailed: t.rowsFailed + c.failed }), { classesComplete: classes.classes - nilaiRows.length, rows: 0, rowsScored: 0, rowsFailed: 0 })
  const absensi = Object.fromEntries(attendanceStatusEnum.enumValues.map((s) => [s, rows.find((r) => r.status === s)?.count ?? 0])) as Record<(typeof attendanceStatusEnum.enumValues)[number], number>
  return {
    academicYear: term.academicYear, kind: term.kind, closed: term.closedAt !== null,
    ...classes, meetingsHeld: meetings.held, meetingsWithoutAbsensi: meetings.withoutAbsensi, absensi, nilai,
  }
}
