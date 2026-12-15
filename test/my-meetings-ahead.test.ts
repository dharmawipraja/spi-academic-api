import { and, eq, isNull } from 'drizzle-orm'
import { afterEach, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classMeetings, classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { rooms } from '../src/modules/rooms/schema.ts'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { call, cookieFor, loginAs, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

// Beranda mahasiswa (SAK-8): a student's meetings of today and of their next class day, as the Pertemuan list has them

const app = createApp()
const at = (iso: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) })
afterEach(() => {
  vi.useRealTimers()
})

type Ahead = {
  today: string
  items: { id: string; date: string; startsAt: string; endsAt: string; course: { code: string; name: string }; kelas: string; room: string | null; lecturers: string[]; cancelledReason: string | null; changes: string[]; originalDate: string }[]
}

// Kelas A has MK201 (Bu Sari, Lab Kitchen) and MK202 on Mondays 08:00; Ayu is in both; Budi moved to kelas B (MK301, Tuesdays) on 2026-10-20
async function setup(now = '2026-11-23T06:00:00+08:00', year = 2026) {
  at(now)
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: year, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A', code: 'FBS26A' })
  const b = await makeCohort({ intakeYear: 2026, label: 'B', code: 'FBS26B' })
  const sari = await makeDosen({ name: 'Bu Sari' })
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  const offer = async (kelasId: string, code: string, slot: { day: number; startsAt: string; endsAt: string; roomId: string | null }) => {
    const mk = await makeCourse(code, 2)
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasId, courseId: mk.id, semester: 1 }).returning())
    expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [slot] } })).status).toBe(200)
    return o
  }
  const mk201 = await offer(a.id, 'MK201', { day: 1, startsAt: '08:00', endsAt: '10:00', roomId: lab.id })
  const mk202 = await offer(a.id, 'MK202', { day: 1, startsAt: '10:00', endsAt: '12:00', roomId: null })
  const mk301 = await offer(b.id, 'MK301', { day: 2, startsAt: '13:00', endsAt: '15:00', roomId: null })
  expect((await call(app, 'PUT', `/api/class-offerings/${mk201.id}/lecturers`, { cookie: staf, json: { userIds: [sari.id] } })).status).toBe(200)
  const ayu = await makeStudent({ cohortId: a.id, nim: '26FBS2001', name: 'Ayu' })
  const budi = await makeStudent({ cohortId: a.id, nim: '26FBS2002', name: 'Budi' })
  const moved = new Date('2026-10-20T09:00:00+08:00')
  for (const o of [mk201, mk202]) {
    await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated' })
    await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: o.id, termId: term.id, courseId: o.courseId, source: 'generated', leftAt: moved, leftReason: 'moved' })
  }
  await db.insert(enrollments).values({ studentProfileId: budi.profileId, offeringId: mk301.id, termId: term.id, courseId: mk301.courseId, source: 'kelas', createdAt: moved })
  await db.update(cohortMemberships).set({ endedAt: moved }).where(and(eq(cohortMemberships.studentProfileId, budi.profileId), isNull(cohortMemberships.endedAt)))
  await db.insert(cohortMemberships).values({ studentProfileId: budi.profileId, cohortId: b.id, startedAt: moved })
  const meetingOn = async (o: { id: string }, date: string) =>
    firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, date))), 'meeting')
  if (year === 2026) {
    // Today's MK202 is cancelled; MK201 of 30 Nov is moved to Wednesday 25 Nov; MK202 of 30 Nov is cancelled too
    await db.update(classMeetings).set({ cancelledReason: 'Dosen sakit' }).where(eq(classMeetings.id, (await meetingOn(mk202, '2026-11-23')).id))
    await db.update(classMeetings).set({ date: '2026-11-25', edited: true }).where(eq(classMeetings.id, (await meetingOn(mk201, '2026-11-30')).id))
    await db.update(classMeetings).set({ cancelledReason: 'Libur' }).where(eq(classMeetings.id, (await meetingOn(mk202, '2026-11-30')).id))
  }
  return { staf, term, a, ayu, budi }
}

const ahead = async (student: { email: string; password: string }): Promise<Ahead> => {
  const res = await call(app, 'GET', '/api/me/meetings-ahead', { cookie: await loginAs(app, student) })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}
const brief = (a: Ahead) => a.items.map((m) => [m.date, m.startsAt, m.course.code, m.cancelledReason, m.changes])

test('a student sees today\'s meetings, cancelled ones with their reason, then their next class day (SAK-8)', async () => {
  const { ayu } = await setup()
  const monday = await ahead(ayu)
  expect(monday.today).toBe('2026-11-23')
  expect(brief(monday)).toEqual([
    ['2026-11-23', '08:00', 'MK201', null, []],
    ['2026-11-23', '10:00', 'MK202', 'Dosen sakit', []],
    // The next day with a class: MK201 moved from 30 Nov
    ['2026-11-25', '08:00', 'MK201', null, ['tanggal']],
  ])
  expect(monday.items[0]).toMatchObject({ course: { code: 'MK201', name: 'Mata Kuliah MK201' }, kelas: 'FBS26A', room: 'Lab Kitchen', lecturers: ['Bu Sari'], endsAt: '10:00' })
  expect(defined(monday.items[2]).originalDate).toBe('2026-11-30')
  // Thursday: nothing today; 30 Nov has only a cancelled meeting, so the next class day is 7 Dec, and 30 Nov shows before it
  // (SAK-77)
  at('2026-11-26T06:00:00+08:00')
  expect(brief(await ahead(ayu))).toEqual([
    ['2026-11-30', '10:00', 'MK202', 'Libur', []],
    ['2026-12-07', '08:00', 'MK201', null, []],
    ['2026-12-07', '10:00', 'MK202', null, []],
  ])
})

test('a student sees only the classes they are still in; staff and dosen can\'t call it (SAK-8)', async () => {
  const { staf, budi } = await setup()
  // Budi left kelas A for kelas B: MK301 on Tuesday, none of kelas A's
  expect(brief(await ahead(budi))).toEqual([['2026-11-24', '13:00', 'MK301', null, []]])
  for (const cookie of [staf, await cookieFor(app, 'dosen'), await cookieFor(app, 'pimpinan')])
    expect((await call(app, 'GET', '/api/me/meetings-ahead', { cookie })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/meetings-ahead')).status).toBe(401)
  // A student with no classes
  const lone = await makeStudent({ nim: '26FBS2009', jurusan: 'FBS', level: 'd2' })
  expect(await ahead(lone)).toEqual({ today: '2026-11-23', items: [], movedAway: [] })
})

test('only the active semester\'s classes count, until it is closed: a prepared next semester is not the next class day (SAK-8)', async () => {
  // Ganjil 2025/2026 (ends 31 Jan 2026), on Tuesday 27 Jan 2026: its last Monday was yesterday. A test clock stays in the
  // past: a new account's temporary password expires 7 days after it was really made
  const { term, a, ayu } = await setup('2026-01-27T06:00:00+08:00', 2025)
  // Genap 2025/2026 is prepared but not started: its Monday class from 2 Feb 2026 already has meetings
  const genap = await makeTerm({ academicYear: 2025, kind: 'genap' })
  const mk401 = firstRow(await db.insert(classOfferings).values({ termId: genap.id, cohortId: a.id, courseId: (await makeCourse('MK401', 2)).id, semester: 2 }).returning())
  expect((await call(app, 'PUT', `/api/class-offerings/${mk401.id}/slots`, { cookie: await cookieFor(app), json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })).status).toBe(200)
  await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: mk401.id, termId: genap.id, courseId: mk401.courseId, source: 'generated' })
  expect((await db.select().from(classMeetings).where(eq(classMeetings.offeringId, mk401.id))).length).toBeGreaterThan(0)
  expect(await ahead(ayu)).toEqual({ today: '2026-01-27', items: [], movedAway: [] })
  // A ganjil meeting moved to Thursday 29 Jan comes, until Tutup semester
  const last = firstRow(await db.select().from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
    .where(and(eq(classOfferings.termId, term.id), eq(classOfferings.cohortId, a.id), eq(classMeetings.date, '2026-01-26'), isNull(classMeetings.cancelledReason))))
  await db.update(classMeetings).set({ date: '2026-01-29', edited: true }).where(eq(classMeetings.id, last.class_meetings.id))
  expect((await ahead(ayu)).items.map((m) => m.date)).toEqual(['2026-01-29'])
  await db.update(terms).set({ closedAt: new Date() }).where(eq(terms.id, term.id))
  expect((await ahead(ayu)).items).toEqual([])
})

// SAK-77 (owner, 2026-12-13): every day up to and including the next class day, whether or not today has a class; a meeting
// moved off one of those days shows on it as moved, as Jadwal still names that day
type Moved = { date: string; originalDate: string; originalStartsAt: string; course: { code: string } }
const movedBrief = (a: Ahead & { movedAway?: Moved[] }) => a.movedAway?.map((m) => [m.originalDate, m.originalStartsAt, m.course.code, m.date])

test('a meeting moved off today, or off a day up to the next class day, shows there as moved; a day of only cancelled meetings shows too (SAK-77)', async () => {
  const { ayu } = await setup()
  // On Monday morning staff move today's MK201 to Thursday 26 Nov
  const today201 = firstRow(await db.select().from(classMeetings).innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
    .where(and(eq(classMeetings.date, '2026-11-23'), eq(classMeetings.startsAt, '08:00'))))
  await db.update(classMeetings).set({ date: '2026-11-26', edited: true }).where(eq(classMeetings.id, today201.class_meetings.id))
  const monday = await ahead(ayu)
  // Today has only the cancelled MK202; the next class day is Wednesday's MK201 (moved from 30 Nov)
  expect(brief(monday)).toEqual([
    ['2026-11-23', '10:00', 'MK202', 'Dosen sakit', []],
    ['2026-11-25', '08:00', 'MK201', null, ['tanggal']],
  ])
  expect(movedBrief(monday)).toEqual([['2026-11-23', '08:00', 'MK201', '2026-11-26']])
  // Thursday has a class (the moved MK201), and the next class day, 7 Dec, still shows, with 30 Nov's cancelled MK202 before it;
  // 30 Nov's MK201 moved to 25 Nov shows on 30 Nov
  at('2026-11-26T06:00:00+08:00')
  const thursday = await ahead(ayu)
  expect(brief(thursday)).toEqual([
    ['2026-11-26', '08:00', 'MK201', null, ['tanggal']],
    ['2026-11-30', '10:00', 'MK202', 'Libur', []],
    ['2026-12-07', '08:00', 'MK201', null, []],
    ['2026-12-07', '10:00', 'MK202', null, []],
  ])
  expect(movedBrief(thursday)).toEqual([['2026-11-30', '08:00', 'MK201', '2026-11-25']])
})
