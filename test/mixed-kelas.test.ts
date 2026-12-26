// A kelas mixes programs (SPI, 2026-11-27): it belongs to a jurusan and an intake, not a program. Its classes come from the
// kurikulum of every program studying in it, and each student sits only in the classes of their own program's kurikulum.
import { and, eq, isNull, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { cohortMemberships, statusPeriods } from '../src/modules/students/schema.ts'
import { removeLatestPeriod } from '../src/modules/students/periods.ts'
import { courseGaps } from '../src/modules/offerings/nilai-math.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, jurusanId, loginAs, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, ownerDb, runsToday, setStatus, studentView, brokenRules } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const planOf = async (cookie: string, termId: string) => (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${termId}`, { cookie })).json()).items[0]
const gen = (cookie: string, termId: string, cohortId: string, semester: number) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts: [{ cohortId, semester }] } })

// The course codes a student sits in now (rows still in the class)
const codesOf = async (profileId: string) => (await db.select({ code: courses.code }).from(enrollments)
  .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).innerJoin(courses, eq(courses.id, classOfferings.courseId))
  .where(and(eq(enrollments.studentProfileId, profileId), isNull(enrollments.leftReason)))).map((r) => r.code).sort()

async function mixed() {
  const kelas = await makeCohort({ code: 'FBS-26A', intakeYear: 2026 })
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await runsToday(term.id)
  const d1 = await makeStudent({ cohortId: kelas.id, level: 'd1', nim: '26FBS1001' })
  const d3 = await makeStudent({ cohortId: kelas.id, level: 'd3', nim: '26FBS3001' })
  return { kelas, term, d1, d3, cookie: await cookieFor(app) }
}

test('a kelas takes students of every program of its jurusan and intake', async () => {
  const cookie = await cookieFor(app)
  const created = await call(app, 'POST', '/api/cohorts', { cookie, json: { jurusanId: await jurusanId('FBS'), intakeYear: 2026, label: 'FBS-26A', currentSemester: 1 } })
  expect(created.status).toBe(201)
  const kelas = await created.json()
  expect(kelas.programs).toEqual([])
  const base = { name: 'Ayu', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', phone: '081234567890', cohortId: kelas.id }
  for (const [nim, level] of [['26FBS1001', 'd1'], ['26FBS2001', 'd2'], ['26FBS3001', 'd3']]) {
    expect((await call(app, 'POST', '/api/students', { cookie, json: { ...base, nim, level } })).status).toBe(201)
  }
  const listed = (await (await call(app, 'GET', '/api/cohorts?pageSize=100', { cookie })).json()).items[0]
  expect(listed.programs).toEqual(['d1', 'd2', 'd3'])
  // The intake still has to match
  const late = await call(app, 'POST', '/api/students', { cookie, json: { ...base, nim: '27FBS1001', level: 'd1', intakeYear: 2027, angkatan: 27 } })
  expect([late.status, (await late.json()).error.code]).toEqual([400, 'COHORT_MISMATCH'])
})

test('programs with the same kurikulum share one class per course', async () => {
  const { kelas, term, d1, d3, cookie } = await mixed()
  const a = await makeCourse('MK101')
  const b = await makeCourse('MK102')
  await makePackage({ level: 'd1', semester: 1, courseIds: [a.id, b.id] })
  await makePackage({ level: 'd3', semester: 1, courseIds: [a.id, b.id] })
  const res = await gen(cookie, term.id, kelas.id, 1)
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 2, enrollmentsCreated: 4, skipped: null })
  expect(await codesOf(d1.profileId)).toEqual(['MK101', 'MK102'])
  expect(await codesOf(d3.profileId)).toEqual(['MK101', 'MK102'])
})

test('where the kurikulum differ, each student sits only in their own program\'s courses', async () => {
  const { kelas, term, d1, d3, cookie } = await mixed()
  const [a, b, c] = [await makeCourse('MK101'), await makeCourse('MK102'), await makeCourse('MK103')]
  await makePackage({ level: 'd1', semester: 1, courseIds: [a.id, b.id] })
  await makePackage({ level: 'd3', semester: 1, courseIds: [a.id, c.id] })
  const plan = (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })).json()).items[0]
  expect(plan).toMatchObject({ programs: ['d1', 'd3'], maxSemester: 6, packageCourses: 3, missingCourses: 3 })
  const res = await gen(cookie, term.id, kelas.id, 1)
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 3, enrollmentsCreated: 4 })
  expect(await codesOf(d1.profileId)).toEqual(['MK101', 'MK102'])
  expect(await codesOf(d3.profileId)).toEqual(['MK101', 'MK103'])

  // A D3 student who joins later gets the D3 courses only. A D2 one has no kurikulum this semester, so no classes, and
  // once their program is corrected to D3 (allowed before they have classes) they join the D3 courses in their kelas.
  const base = { name: 'Budi', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, gender: 'l', birthPlace: 'Denpasar', birthDate: '2005-07-16', phone: '081234567890', cohortId: kelas.id }
  const late = await (await call(app, 'POST', '/api/students', { cookie, json: { ...base, nim: '26FBS3002', level: 'd3' } })).json()
  expect(await codesOf(late.id)).toEqual(['MK101', 'MK103'])
  const d2 = await (await call(app, 'POST', '/api/students', { cookie, json: { ...base, nim: '26FBS2002', level: 'd2' } })).json()
  expect(await codesOf(d2.id)).toEqual([])
  expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { level: 'd3' } })).status).toBe(200)
  expect(await codesOf(d2.id)).toEqual(['MK101', 'MK103'])
})

test('after D1\'s two semesters only the longer programs get classes', async () => {
  const { kelas, term, d1, d3, cookie } = await mixed()
  await makePackage({ level: 'd3', semester: 5, courseIds: [(await makeCourse('MK301')).id] })
  const res = await gen(cookie, term.id, kelas.id, 5)
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 1, skipped: null })
  expect(await codesOf(d1.profileId)).toEqual([])
  expect(await codesOf(d3.profileId)).toEqual(['MK301'])

  // A kelas of D1 students only stops at semester 2, and one with no students has nothing to take classes from
  const onlyD1 = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  await makeStudent({ cohortId: onlyD1.id, level: 'd1', nim: '26FBS1002' })
  expect((await (await gen(cookie, term.id, onlyD1.id, 3)).json()).items[0].skipped).toBe('Semester melebihi jumlah semester program')
  const empty = await makeCohort({ code: 'FBS-26C', intakeYear: 2026 })
  expect((await (await gen(cookie, term.id, empty.id, 1)).json()).items[0].skipped).toBe('Kelas ini belum punya mahasiswa In house atau Magang')
})

test('the plan names a program whose kurikulum is empty, though another program\'s is filled', async () => {
  const { term, cookie } = await mixed()
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  expect(await planOf(cookie, term.id)).toMatchObject({ programs: ['d1', 'd3'], emptyPrograms: ['d3'], packageCourses: 1 })
  await makePackage({ level: 'd3', semester: 1, courseIds: [(await makeCourse('MK102')).id] })
  expect(await planOf(cookie, term.id)).toMatchObject({ emptyPrograms: [], packageCourses: 2 })
})

test('the plan says, for each semester staff can pick, which programs\' kurikulum is empty (SAK-41)', async () => {
  const { term, cookie } = await mixed()
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  await makePackage({ level: 'd3', semester: 1, courseIds: [(await makeCourse('MK102')).id] })
  await makePackage({ level: 'd3', semester: 5, courseIds: [(await makeCourse('MK501')).id, (await makeCourse('MK502')).id] })
  const row = await planOf(cookie, term.id)
  expect(row.maxSemester).toBe(6)
  // A magang or tugas akhir semester, or one past a program's last, is never an empty kurikulum
  expect(row.bySemester).toEqual([
    { semester: 1, emptyPrograms: [], packageCourses: 2 },
    { semester: 2, emptyPrograms: ['d3'], packageCourses: 0 },
    { semester: 3, emptyPrograms: [], packageCourses: 0 },
    { semester: 4, emptyPrograms: [], packageCourses: 0 },
    { semester: 5, emptyPrograms: [], packageCourses: 2 },
    { semester: 6, emptyPrograms: [], packageCourses: 0 },
  ])
})

test('the plan does not call a magang semester\'s kurikulum empty', async () => {  // SPI, 2026-12-01
  const kelas = await makeCohort({ code: 'FBS-26A', intakeYear: 2026, currentSemester: 2 })
  const term = await makeTerm({ academicYear: 2026, kind: 'genap', isActive: true })
  await makeStudent({ cohortId: kelas.id, level: 'd1', nim: '26FBS1001' })
  await makeStudent({ cohortId: kelas.id, level: 'd3', nim: '26FBS3001' })
  await makePackage({ level: 'd3', semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  expect(await planOf(await cookieFor(app), term.id)).toMatchObject({ proposedSemester: 2, programs: ['d1', 'd3'], emptyPrograms: [], packageCourses: 1 })
})

test('Buat kelas kuliah names a magang semester as the reason, not an empty kurikulum', async () => {  // SPI, 2026-12-01
  const kelas = await makeCohort({ code: 'FBS-26A', intakeYear: 2026, currentSemester: 2 })
  const term = await makeTerm({ academicYear: 2026, kind: 'genap', isActive: true })
  await makeStudent({ cohortId: kelas.id, level: 'd1', nim: '26FBS1001' })
  const cookie = await cookieFor(app)
  expect((await (await gen(cookie, term.id, kelas.id, 2)).json()).items[0].skipped).toBe('Semester 2 adalah semester magang untuk program kelas ini, tanpa kelas kuliah')
  expect((await (await gen(cookie, term.id, kelas.id, 1)).json()).items[0].skipped).toBe('Kurikulum semester 1 masih kosong')
})

const lanjutD2 = async (cookie: string, profileId: string, cohortId: string) =>
  call(app, 'POST', `/api/students/${profileId}/continue`, { cookie, json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, cohortId } })

test('a D1 student who continues to D2 can stay in their kelas, keeping its intake year, and Urungkan puts them back', async () => {
  const { kelas, d1, cookie } = await mixed()
  const res = await lanjutD2(cookie, d1.profileId, kelas.id)
  expect(res.status).toBe(201)
  const d2 = await res.json()
  expect(d2.cohort.id).toBe(kelas.id)
  expect(await brokenRules()).toEqual([])
  expect((await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie })).status).toBe(200)
  const back = await (await call(app, 'GET', `/api/students/${d1.profileId}`, { cookie })).json()
  expect(back.cohort.id).toBe(kelas.id)
  expect(await brokenRules()).toEqual([])
})

test('staying in the kelas, the D2 entry counts the D1 row of a class both share: one row on the sheet, and Urungkan gives it back as it was', async () => {
  const { kelas, term, d1, cookie } = await mixed()
  const mk = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk.id] })
  await gen(cookie, term.id, kelas.id, 1)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d1.profileId)))
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  // The D1 row stays on the sheet marked and counts for D2 (latestCourseNilai follows the chain), so D2 takes no second one,
  // not on a re-run of Buat kelas kuliah nor by hand either
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d2.id))).toEqual([])
  expect(defined((await db.select().from(enrollments).where(eq(enrollments.id, row.id)))[0]).leftReason).toBe('status')
  await gen(cookie, term.id, kelas.id, 1)
  const byHand = await call(app, 'POST', `/api/class-offerings/${row.offeringId}/enrollments`, { cookie, json: { studentProfileId: d2.id } })
  expect([byHand.status, (await byHand.json()).error.code]).toEqual([409, 'COURSE_ALREADY_TAKEN'])
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d2.id))).toEqual([])
  expect(await brokenRules()).toEqual([])
  // The second row the old code made is what the data check now names
  const twice = firstRow(await db.insert(enrollments).values({ studentProfileId: d2.id, offeringId: row.offeringId, source: 'kelas' }).returning())
  expect(await brokenRules()).toEqual(['a class held by a program and by an earlier program of the same student'])
  await db.delete(enrollments).where(eq(enrollments.id, twice.id))
  const [marked] = await db.select().from(enrollments).where(eq(enrollments.id, row.id))
  // Its nilai is D2's: missing at first, passed once given
  expect(await courseGaps(db, d2.id)).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: null }])
  await db.update(enrollments).set({ scoreKehadiran: '80', scoreTugas: '80', scoreSikap: '80', scorePraktik: '80', scoreUjian: '80' }).where(eq(enrollments.id, row.id))
  expect(await courseGaps(db, d2.id)).toEqual([])
  // Urungkan: D1 is back in the same row, with its nilai, and its kelas history shows no leaving
  expect((await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie })).status).toBe(200)
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d1.profileId))).toEqual([{ ...marked, leftAt: null, leftReason: null, scoreKehadiran: '80.00', scoreTugas: '80.00', scoreSikap: '80.00', scorePraktik: '80.00', scoreUjian: '80.00' }])
  const history = await (await call(app, 'GET', `/api/students/${d1.profileId}/history`, { cookie })).json()
  expect(history.kelas.map((k: { cohort: { id: string }; endedOn: string | null }) => [k.cohort.id, k.endedOn])).toEqual([[kelas.id, null]])
  expect(await brokenRules()).toEqual([])
})

test('after a mid-semester Lanjut program the student keeps their seat in the shared class: listed once on its absensi, markable, counted, and named as continued', async () => {
  const { kelas, term, d1, cookie } = await mixed()
  const mk = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk.id] })
  await gen(cookie, term.id, kelas.id, 1)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d1.profileId)))
  const today = witaDate(new Date())
  const m = firstRow([...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${row.offeringId}, ${today}, '08:00', ${today}, '08:00', '10:00') returning id`))] as { id: string }[])
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  // Absensi keys on the row's own entry (D1), where its nilai sits too
  const read = await call(app, 'GET', `/api/class-meetings/${m.id}/attendance`, { cookie })
  expect(read.status, await read.clone().text()).toBe(200)
  const listed = (await read.json()).students
  expect(listed.map((r: { studentProfileId: string }) => r.studentProfileId)).toEqual([d1.profileId])
  const saved = await call(app, 'PUT', `/api/class-meetings/${m.id}/attendance`, { cookie, json: { materi: 'Pengantar', metode: 'Ceramah', statuses: [{ studentProfileId: d1.profileId, status: 'hadir' }] } })
  expect(saved.status).toBe(200)
  const rekap = await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}/attendance-summary`, { cookie })).json()
  expect(rekap.items.map((r: { studentProfileId: string; hadir: number }) => [r.studentProfileId, r.hadir])).toEqual([[d1.profileId, 1]])
  const meetings = await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}/meetings`, { cookie })).json()
  expect(meetings.items.find((x: { id: string }) => x.id === m.id).attendance).toEqual({ filled: 1, listed: 1 })
  // The sheet and the class list name the program the row now counts for
  const sheet = await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}/nilai`, { cookie })).json()
  expect(sheet.rows.map((r: { studentProfileId: string; left: boolean; continuedAs: string | null }) => [r.studentProfileId, r.left, r.continuedAs])).toEqual([[d1.profileId, true, 'd2']])
  const detail = await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}`, { cookie })).json()
  expect(detail.students.map((r: { studentProfileId: string; continuedAs: string | null }) => [r.studentProfileId, r.continuedAs])).toEqual([[d1.profileId, 'd2']])
  // Counted as in the class, not as one who left
  expect([detail.studentCount, detail.leftCount]).toEqual([1, 0])
  const list = await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}&sort=studentCount`, { cookie })).json()
  expect(list.items.map((o: { studentCount: number; leftCount: number }) => [o.studentCount, o.leftCount])).toEqual([[1, 0]])
  expect(d2.id).not.toBe(d1.profileId)
  // The student's own KRS lists it too, with its SKS (audit 2026-12-08)
  const krs = await (await call(app, 'GET', '/api/me/krs', { cookie: await loginAs(app, d1) })).json()
  expect([krs.items.map((i: { course: { code: string } }) => i.course.code), krs.totalSks]).toEqual([['MK101'], 3])
})

// MK101 is the D1 student's class and stays their seat after Lanjut program to D2; MK102 is the D3 student's, who is on
// Cuti. MK101's one meeting is tomorrow
async function seatAndCuti() {
  const { kelas, term, d1, d3, cookie } = await mixed()
  const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
  const mk101 = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk101.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk101.id] })
  await makePackage({ level: 'd3', semester: 1, courseIds: [(await makeCourse('MK102')).id] })
  await gen(cookie, term.id, kelas.id, 1)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d1.profileId)))
  await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${row.offeringId}, ${tomorrow}, '08:00', ${tomorrow}, '08:00', '10:00')`)
  expect((await lanjutD2(cookie, d1.profileId, kelas.id)).status).toBe(201)
  await setStatus(d3.profileId, 'cuti')
  return { kelas, term, d1, cookie }
}

test('after a mid-semester Lanjut program the student\'s Beranda and Absensi saya, and the kelas rekap, still have them in the class', async () => {
  const { kelas, term, d1, cookie } = await seatAndCuti()
  const own = await loginAs(app, d1)
  const codes = (body: { items: { course: { code: string } }[] }) => body.items.map((i) => i.course.code)
  expect(codes(await (await call(app, 'GET', '/api/me/meetings-ahead', { cookie: own })).json())).toEqual(['MK101'])
  // No meeting of it has happened yet, so it shows only because they are still in it
  expect(codes(await (await call(app, 'GET', '/api/me/absensi', { cookie: own })).json())).toEqual(['MK101'])
  const rekap = await (await call(app, 'GET', `/api/cohorts/${kelas.id}/attendance-summary?termId=${term.id}`, { cookie })).json()
  expect(rekap.rows.map((r: { nim: string; left: boolean }) => [r.nim, r.left])).toEqual([['26FBS1001', false], ['26FBS3001', true]])
})

test('Kelas kuliah sorts by the mahasiswa it shows: a continued seat counts, one on Cuti doesn\'t', async () => {
  const { term, cookie } = await seatAndCuti()
  const list = await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}&sort=studentCount`, { cookie })).json()
  expect(list.items.map((o: { course: { code: string }; studentCount: number }) => [o.course.code, o.studentCount])).toEqual([['MK102', 0], ['MK101', 1]])
})

// Kelas A (from mixed) and B of the same intake, each with a class of MK101, which D1 and D2 share
async function twoKelas() {
  const { kelas, term, d1, cookie } = await mixed()
  const mk = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk.id] })
  const b = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  await makeStudent({ cohortId: b.id, level: 'd1', nim: '26FBS1002' })
  await gen(cookie, term.id, kelas.id, 1)
  await gen(cookie, term.id, b.id, 1)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d1.profileId)))
  const inB = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, b.id)))
  return { kelas, b, term, d1, cookie, row, inB }
}
const rowsOf = (profileId: string) => db.select({ offeringId: enrollments.offeringId, leftReason: enrollments.leftReason, scoreUjian: enrollments.scoreUjian }).from(enrollments).where(eq(enrollments.studentProfileId, profileId))
const sheetOf = async (cookie: string, offeringId: string) => ((await (await call(app, 'GET', `/api/class-offerings/${offeringId}/nilai`, { cookie })).json()).rows as { studentProfileId: string; left: boolean; continuedAs: string | null }[])
  .map((r) => [r.studentProfileId, r.left, r.continuedAs])
const scored = { scoreKehadiran: '80', scoreTugas: '80', scoreSikap: '80', scorePraktik: '80', scoreUjian: '80' }

test('Lanjut program into another kelas of the intake: the D2 entry takes that kelas\'s class with a row of its own, on its absensi and sheet', async () => {
  const { b, d1, cookie, row, inB } = await twoKelas()
  const today = witaDate(new Date())
  const m = firstRow([...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${inB.id}, ${today}, '08:00', ${today}, '08:00', '10:00') returning id`))] as { id: string }[])
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  expect(await rowsOf(d2.id)).toEqual([{ offeringId: inB.id, leftReason: null, scoreUjian: null }])
  // The D1 row stays in A's class as history, marked: no seat there, as the student sits in B
  expect(await sheetOf(cookie, row.offeringId)).toEqual([[d1.profileId, true, null]])
  expect((await sheetOf(cookie, inB.id)).map((r) => r[0])).toContain(d2.id)
  const listed = (await (await call(app, 'GET', `/api/class-meetings/${m.id}/attendance`, { cookie })).json()).students
  expect(listed.map((r: { studentProfileId: string }) => r.studentProfileId)).toContain(d2.id)
  // The D2 row's nilai is the one Luluskan reads
  await db.update(enrollments).set(scored).where(eq(enrollments.studentProfileId, d2.id))
  expect(await courseGaps(db, d2.id)).toEqual([])
  expect(await brokenRules()).toEqual([])
})

test('a hand add of the D2 entry is refused only into the class its D1 row sits in', async () => {
  const { kelas, d1, cookie, row, inB } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  const add = (offeringId: string) => call(app, 'POST', `/api/class-offerings/${offeringId}/enrollments`, { cookie, json: { studentProfileId: d2.id } })
  const same = await add(row.offeringId)
  expect([same.status, (await same.json()).error.code]).toEqual([409, 'COURSE_ALREADY_TAKEN'])
  expect((await add(inB.id)).status).toBe(201)
  expect(await rowsOf(d2.id)).toEqual([{ offeringId: inB.id, leftReason: null, scoreUjian: null }])
  expect(await brokenRules()).toEqual([])
})

test('a kelas move after Lanjut program takes the seat along: the D1 row leaves A\'s list and its nilai follows to the D2 row in B', async () => {
  const { kelas, b, d1, cookie, row, inB } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  await db.update(enrollments).set(scored).where(eq(enrollments.id, row.id))
  expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId: b.id } })).status).toBe(200)
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'moved', scoreUjian: '80.00' }])
  expect(await rowsOf(d2.id)).toEqual([{ offeringId: inB.id, leftReason: null, scoreUjian: '80.00' }])
  expect(await sheetOf(cookie, row.offeringId)).toEqual([])
  expect((await sheetOf(cookie, inB.id)).map((r) => r[0])).toContain(d2.id)
  expect(await courseGaps(db, d2.id)).toEqual([])
  expect(await brokenRules()).toEqual([])
  // Back to A: a row of its own there, the nilai following again
  expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId: kelas.id } })).status).toBe(200)
  expect(await rowsOf(d2.id)).toEqual(expect.arrayContaining([{ offeringId: row.offeringId, leftReason: null, scoreUjian: '80.00' }]))
  expect(await brokenRules()).toEqual([])
})

test('Pulihkan brings the D1 row back marked, beside the row the D2 entry took in another kelas\'s class, as after a hand add there', async () => {
  const { kelas, d1, cookie, row, inB } = await twoKelas()
  expect((await call(app, 'POST', `/api/class-offerings/${row.offeringId}/cancel`, { cookie })).status).toBe(200)
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect((await call(app, 'POST', `/api/class-offerings/${inB.id}/enrollments`, { cookie, json: { studentProfileId: d2.id } })).status).toBe(201)
  expect((await call(app, 'POST', `/api/class-offerings/${row.offeringId}/restore`, { cookie })).status).toBe(200)
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'status', scoreUjian: null }])
  // Not the student's seat: they sit in B
  expect(await sheetOf(cookie, row.offeringId)).toEqual([[d1.profileId, true, null]])
  expect(await brokenRules()).toEqual([])
})

test('a kelas move onto a class where the D1 row sits takes the nilai the D2 entry had in the old kelas onto that row', async () => {
  const { kelas, b, d1, cookie, row, inB } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  await db.update(enrollments).set(scored).where(eq(enrollments.studentProfileId, d2.id))
  expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId: kelas.id } })).status).toBe(200)
  expect(await rowsOf(d2.id)).toEqual([{ offeringId: inB.id, leftReason: 'moved', scoreUjian: '80.00' }])
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'status', scoreUjian: '80.00' }])
  expect(await sheetOf(cookie, row.offeringId)).toEqual([[d1.profileId, true, 'd2']])
  expect(await courseGaps(db, d2.id)).toEqual([])
  expect(await brokenRules()).toEqual([])
})

test('nilai emptied on the D1 row stays empty in a third kelas: an older one of the D2 entry does not come back', async () => {
  const { kelas, b, term, d1, cookie, row } = await twoKelas()
  const c = await makeCohort({ code: 'FBS-26C', intakeYear: 2026 })
  await makeStudent({ cohortId: c.id, level: 'd1', nim: '26FBS1003' })
  await gen(cookie, term.id, c.id, 1)
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  const move = async (cohortId: string) => expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId } })).status).toBe(200)
  await db.update(enrollments).set(scored).where(eq(enrollments.studentProfileId, d2.id))
  await move(kelas.id)
  await db.update(enrollments).set({ scoreKehadiran: null, scoreTugas: null, scoreSikap: null, scorePraktik: null, scoreUjian: null }).where(eq(enrollments.id, row.id))
  await move(c.id)
  const inC = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, c.id)))
  expect(await rowsOf(d2.id)).toContainEqual({ offeringId: inC.id, leftReason: null, scoreUjian: null })
  expect(await brokenRules()).toEqual([])
})

test.each([[true], [false]])('Urungkan lanjut program after a move (%s) or a Lanjut into another kelas puts D1 back in its class in A', async (moveAfter) => {
  const { kelas, b, d1, cookie, row } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, moveAfter ? kelas.id : b.id)).json()
  if (moveAfter) expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId: b.id } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie })).status).toBe(200)
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: null, scoreUjian: null }])
  expect(await brokenRules()).toEqual([])
})

// Day `n` from today (WITA) and 09:00 WITA on it
const dayFrom = (n: number) => {
  const [y, mo, d] = witaDate(new Date()).split('-').map(Number)
  return new Date(Date.UTC(defined(y, 'year'), defined(mo, 'month') - 1, defined(d, 'day') + n)).toISOString().slice(0, 10)
}
const nineOn = (n: number) => new Date(`${dayFrom(n)}T09:00:00+08:00`)

// The shared class with meetings 20 and 10 days ago and today; listed() says whether the student is on each one's absensi
async function seatMeetings() {
  const { kelas, term, d1, cookie } = await mixed()
  const mk = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk.id] })
  await gen(cookie, term.id, kelas.id, 1)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d1.profileId)))
  const meetings: string[] = []
  for (const n of [-20, -10, 0]) {
    meetings.push(defined(([...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
      values (${row.offeringId}, ${dayFrom(n)}, '08:00', ${dayFrom(n)}, '08:00', '10:00') returning id`))] as { id: string }[])[0]).id)
  }
  const listed = async () => {
    const out: boolean[] = []
    for (const m of meetings) out.push(((await (await call(app, 'GET', `/api/class-meetings/${m}/attendance`, { cookie })).json()).students as unknown[]).length > 0)
    return out
  }
  return { kelas, term, d1, cookie, row, listed }
}

test('a D1 row continued after a Cuti is not on the absensi of the meetings while on Cuti, and is again from the Lanjut program on', async () => {
  const { kelas, d1, cookie, row, listed } = await seatMeetings()
  await setStatus(d1.profileId, 'cuti')
  await db.update(enrollments).set({ leftAt: nineOn(-15) }).where(eq(enrollments.id, row.id))
  expect((await lanjutD2(cookie, d1.profileId, kelas.id)).status).toBe(201)
  expect(await listed()).toEqual([true, false, true])
})

test('a D1 row continued by a D2 entry that later went on Cuti stays on the absensi of the meetings D2 was In house for', async () => {
  const { kelas, d1, cookie, row, listed } = await seatMeetings()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  await db.update(enrollments).set({ leftAt: nineOn(-15) }).where(eq(enrollments.id, row.id))
  await ownerDb.execute(sql`update status_periods set started_on = ${dayFrom(-15)} where student_profile_id = ${d2.id}`)
  await setStatus(d2.id, 'cuti')
  await ownerDb.execute(sql`update status_periods set started_on = ${dayFrom(-5)} where student_profile_id = ${d2.id} and status = 'cuti'`)
  expect(await listed()).toEqual([true, true, false])
})

test.each([[true], [false]])('a kelas move some days after Lanjut program keeps the D1 row on the absensi of the days in between (new kelas has the course: %s)', async (hasCourse) => {
  const { kelas, d1, cookie, row, listed } = await seatMeetings()
  const b = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  if (hasCourse) {
    await makeStudent({ cohortId: b.id, level: 'd1', nim: '26FBS1002' })
    await gen(cookie, defined((await db.select().from(classOfferings).where(eq(classOfferings.id, row.offeringId)))[0]).termId, b.id, 1)
  }
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  // The Lanjut was 15 days ago
  await db.update(enrollments).set({ leftAt: nineOn(-15) }).where(eq(enrollments.id, row.id))
  await ownerDb.execute(sql`update student_profiles set created_at = ${nineOn(-15).toISOString()}::timestamptz where id = ${d2.id}`)
  await ownerDb.execute(sql`update status_periods set started_on = ${dayFrom(-15)} where student_profile_id = ${d2.id}`)
  expect(await listed()).toEqual([true, true, true])
  expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId: b.id } })).status).toBe(200)
  expect(await listed()).toEqual([true, true, false])
  expect(await brokenRules()).toEqual([])
})

// The seat after Lanjut program follows a kelas move made in two saves (through no kelas) or while the later program is
// not In house, as a one-save move: its absensi days stay, and its nilai go to the new kelas's class
async function seatToMove() {
  const { kelas, d1, cookie, row, listed } = await seatMeetings()
  const b = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  await makeStudent({ cohortId: b.id, level: 'd1', nim: '26FBS1002' })
  const term = defined((await db.select().from(classOfferings).where(eq(classOfferings.id, row.offeringId)))[0]).termId
  await gen(cookie, term, b.id, 1)
  const inB = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, b.id)))
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  // The Lanjut was 15 days ago, and the dosen gave the nilai on the D1 row, D2's seat
  await db.update(enrollments).set({ leftAt: nineOn(-15), ...scored }).where(eq(enrollments.id, row.id))
  await ownerDb.execute(sql`update student_profiles set created_at = ${nineOn(-15).toISOString()}::timestamptz where id = ${d2.id}`)
  await ownerDb.execute(sql`update status_periods set started_on = ${dayFrom(-15)} where student_profile_id = ${d2.id}`)
  expect(await listed()).toEqual([true, true, true])
  const patch = async (json: object) => { const r = await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json }); expect(r.status, await r.clone().text()).toBe(200) }
  return { b, d1, d2, row, inB, listed, patch }
}

test('a kelas move in two saves, through no kelas, after Lanjut program keeps the seat\'s absensi days and carries its nilai', async () => {
  const { b, d1, d2, row, inB, listed, patch } = await seatToMove()
  await patch({ cohortId: null })
  expect(await listed()).toEqual([true, true, false])
  await patch({ cohortId: b.id })
  expect(await listed()).toEqual([true, true, false])
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'moved', scoreUjian: '80.00' }])
  expect(await rowsOf(d2.id)).toEqual([{ offeringId: inB.id, leftReason: null, scoreUjian: '80.00' }])
  expect(await brokenRules()).toEqual([])
})

test('a kelas move after Lanjut program while the later program is on Cuti keeps the seat\'s absensi days up to the Cuti, and its nilai follow on the return', async () => {
  const { b, d1, d2, row, inB, listed, patch } = await seatToMove()
  await patch({ status: 'cuti', statusReason: 'Sakit', statusSince: dayFrom(-5) })
  expect(await listed()).toEqual([true, true, false])
  await patch({ cohortId: b.id })
  expect(await listed()).toEqual([true, true, false])
  await patch({ status: 'in_house' })
  expect(await listed()).toEqual([true, true, false])
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'moved', scoreUjian: '80.00' }])
  expect(await rowsOf(d2.id)).toEqual([{ offeringId: inB.id, leftReason: null, scoreUjian: '80.00' }])
  expect(await brokenRules()).toEqual([])
})

test('a move in two saves after a Lanjut program into another kelas leaves the earlier program\'s row in its own kelas as history', async () => {
  const { kelas, b, term, d1, cookie, row, inB } = await twoKelas()
  await db.update(enrollments).set(scored).where(eq(enrollments.id, row.id))
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  const c = await makeCohort({ code: 'FBS-26C', intakeYear: 2026 })
  await makeStudent({ cohortId: c.id, level: 'd1', nim: '26FBS1003' })
  await gen(cookie, term.id, c.id, 1)
  const inC = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, c.id)))
  for (const cohortId of [null, c.id]) expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { cohortId } })).status).toBe(200)
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'status', scoreUjian: '80.00' }])
  expect((await rowsOf(d2.id)).sort((x, y) => x.offeringId === inB.id ? -1 : y.offeringId === inB.id ? 1 : 0))
    .toEqual([{ offeringId: inB.id, leftReason: 'moved', scoreUjian: null }, { offeringId: inC.id, leftReason: null, scoreUjian: null }])
  expect(kelas.id).not.toBe(c.id)
  expect(await brokenRules()).toEqual([])
})

test('a Cuti recorded with an earlier Sejak takes the student off the absensi from that day, and Perbaiki of the day moves it', async () => {
  const { kelas, d1, cookie, listed } = await seatMeetings()
  const cuti = await call(app, 'PATCH', `/api/students/${d1.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: dayFrom(-15) } })
  expect(cuti.status, await cuti.clone().text()).toBe(200)
  expect(await listed()).toEqual([true, false, false])
  const period = firstRow(await db.select().from(statusPeriods).where(and(eq(statusPeriods.studentProfileId, d1.profileId), eq(statusPeriods.current, true))))
  expect((await call(app, 'PATCH', `/api/students/${d1.profileId}/periods/${period.id}`, { cookie, json: { startedOn: dayFrom(-5) } })).status).toBe(200)
  expect(await listed()).toEqual([true, true, false])
  // A row added later (kelas) never leaves before it was made
  const late = await makeStudent({ cohortId: kelas.id, level: 'd1', nim: '26FBS1009', statusSince: dayFrom(-30) })
  expect((await call(app, 'PATCH', `/api/students/${late.profileId}`, { cookie, json: { cohortId: null } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${late.profileId}`, { cookie, json: { cohortId: kelas.id } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${late.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: dayFrom(-15) } })).status).toBe(200)
  const row = firstRow(await db.select().from(enrollments).where(and(eq(enrollments.studentProfileId, late.profileId), eq(enrollments.leftReason, 'status'))))
  expect([row.source, row.leftAt!.getTime() >= row.createdAt.getTime()]).toEqual(['kelas', true])
  expect(await brokenRules()).toEqual([])
})

test('Keluarkan of a continued seat, then Tambah mahasiswa of the later program, brings the same row back with its nilai and absensi days; a re-run leaves it out meanwhile', async () => {
  const { kelas, d1, cookie, row, listed } = await seatMeetings()
  await setStatus(d1.profileId, 'cuti')
  await db.update(enrollments).set({ leftAt: nineOn(-15), ...scored }).where(eq(enrollments.id, row.id))
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect((await call(app, 'DELETE', `/api/class-offerings/${row.offeringId}/enrollments/${row.id}`, { cookie })).status).toBe(204)
  // Taken out by hand: a re-run of Buat kelas kuliah doesn't put the D2 entry in with a row of its own
  const term = defined((await db.select().from(classOfferings).where(eq(classOfferings.id, row.offeringId)))[0]).termId
  await gen(cookie, term, kelas.id, 1)
  expect(await rowsOf(d2.id)).toEqual([])
  expect(await brokenRules()).toEqual([])
  expect((await call(app, 'POST', `/api/class-offerings/${row.offeringId}/enrollments`, { cookie, json: { studentProfileId: d2.id } })).status).toBe(201)
  expect(await rowsOf(d2.id)).toEqual([])
  expect(await rowsOf(d1.profileId)).toEqual([{ offeringId: row.offeringId, leftReason: 'status', scoreUjian: '80.00' }])
  expect(await sheetOf(cookie, row.offeringId)).toEqual([[d1.profileId, true, 'd2']])
  expect(await listed()).toEqual([true, false, true])
  expect(await brokenRules()).toEqual([])
})

test('Urungkan lanjut program is refused once the new program has a nilai or absensi in a class', async () => {
  const { kelas, term, d1, cookie } = await mixed()
  const mk = await makeCourse('MK101')
  const own = await makeCourse('MK201')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk.id, own.id] })
  await gen(cookie, term.id, kelas.id, 1)
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect(await codesOf(d2.id)).toEqual([])
  // MK201 is D2's alone, made by a run now D2 is in the kelas
  await gen(cookie, term.id, kelas.id, 1)
  expect(await codesOf(d2.id)).toEqual(['MK201'])
  // The student page says ahead whether Urungkan lanjut program would be refused, by the same check
  const blocked = async () => (await (await call(app, 'GET', `/api/students/${d2.id}`, { cookie })).json()).cancelContinueBlocked
  expect(await blocked()).toBe(false)
  await db.update(enrollments).set({ scoreTugas: '80' }).where(eq(enrollments.studentProfileId, d2.id))
  expect(await blocked()).toBe(true)
  expect((await (await call(app, 'GET', `/api/students/${d1.profileId}`, { cookie })).json()).cancelContinueBlocked).toBe(false)
  const undo = await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie })
  expect([undo.status, (await undo.json()).error]).toEqual([409, { code: 'CONTINUE_IN_USE', message: 'Program baru ini sudah dipakai (bukan In house lagi, atau sudah punya nilai, absensi, kelas kuliah yang ditambahkan sendiri atau di semester yang sudah ditutup, catatan magang atau data kelulusan), jadi lanjut programnya tidak bisa diurungkan.' }])
  expect(await codesOf(d2.id)).toEqual(['MK201'])
})

const studentOf = async (cookie: string, id: string) => (await call(app, 'GET', `/api/students/${id}`, { cookie })).json()
const kelasOf = async (cookie: string) => (await (await call(app, 'GET', '/api/cohorts?pageSize=100', { cookie })).json()).items[0]

test('Lulus takes the student out of the kelas, and undoing it puts them back', async () => {
  // Lulus set straight as a step, without the laporan and wisuda records the real flow makes: only the kelas rules are asked
  const kelasBroken = async () => (await brokenRules()).filter((n) => n.includes('kelas'))
  const { kelas, d1, cookie } = await mixed()
  await setStatus(d1.profileId, 'lulus')
  expect((await studentOf(cookie, d1.profileId)).cohort).toBeNull()
  expect(await kelasOf(cookie)).toMatchObject({ programs: ['d3'], studentCount: 1 })
  expect(await kelasBroken()).toEqual([])
  // A graduate can't be put back into a kelas by hand
  const moved = await call(app, 'PATCH', `/api/students/${d1.profileId}`, { cookie, json: { cohortId: kelas.id } })
  expect([moved.status, (await moved.json()).error.code]).toEqual([409, 'PROGRAM_LOCKED'])

  await db.transaction((tx) => removeLatestPeriod(tx, d1.profileId))
  expect((await studentOf(cookie, d1.profileId)).cohort.id).toBe(kelas.id)
  expect(await kelasOf(cookie)).toMatchObject({ programs: ['d1', 'd3'], studentCount: 2 })
  expect(await kelasBroken()).toEqual([])
})

test('a program whose only members are on Cuti gets no classes; back In house, the student page says the kelas needs another run', async () => {
  const { kelas, term, d1, d3, cookie } = await mixed()
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  await makePackage({ level: 'd3', semester: 1, courseIds: [(await makeCourse('MK102')).id] })
  await setStatus(d1.profileId, 'cuti')
  expect(await planOf(cookie, term.id)).toMatchObject({ programs: ['d3'], cutiPrograms: ['d1'], packageCourses: 1 })
  expect((await (await gen(cookie, term.id, kelas.id, 1)).json()).items[0]).toMatchObject({ offeringsCreated: 1, skipped: null })
  expect(await codesOf(d3.profileId)).toEqual(['MK102'])
  // Not while on Cuti: the run would make classes nobody sits in
  expect((await studentOf(cookie, d1.profileId)).missingClasses).toBe(0)

  expect((await call(app, 'PATCH', `/api/students/${d1.profileId}`, { cookie, json: { status: 'in_house' } })).status).toBe(200)
  expect(await studentOf(cookie, d1.profileId)).toMatchObject({ missingClasses: 1 })
  expect(await planOf(cookie, term.id)).toMatchObject({ programs: ['d1', 'd3'], cutiPrograms: [], missingCourses: 1 })
  expect((await (await gen(cookie, term.id, kelas.id, 1)).json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 1 })
  expect(await codesOf(d1.profileId)).toEqual(['MK101'])
  expect((await studentOf(cookie, d1.profileId)).missingClasses).toBe(0)
  expect(await brokenRules()).toEqual([])
})

test('a D2 entry continued into a kelas whose classes were made without D2 is told the kelas needs another run', async () => {
  const { kelas, term, d1, cookie } = await mixed()
  const shared = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [shared.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [shared.id, (await makeCourse('MK201')).id] })
  await gen(cookie, term.id, kelas.id, 1)
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect(d2.missingClasses).toBe(1)
  // MK101 is held by the D1 row, which counts for D2
  expect(await codesOf(d2.id)).toEqual([])
  await gen(cookie, term.id, kelas.id, 1)
  expect(await codesOf(d2.id)).toEqual(['MK201'])
  expect((await studentOf(cookie, d2.id)).missingClasses).toBe(0)
})

test('missing classes are counted from the kelas\'s latest semester: after a Ganjil and a Genap, a D2 kelas is at its magang semester', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  const d2 = await makeStudent({ cohortId: kelas.id, level: 'd2', nim: '26FBS2001' })
  for (const [n, kind] of [[1, 'ganjil'], [2, 'genap']] as const) {
    const course = await makeCourse(`MK${n}01`)
    await makePackage({ level: 'd2', semester: n, courseIds: [course.id] })
    const term = await makeTerm({ academicYear: 2026, kind, closed: true })
    await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: course.id, semester: n })
  }
  await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  expect((await studentOf(cookie, d2.profileId)).missingClasses).toBe(0)
})

test('a D1 kelas with no classes in its magang semester tells a student who continued to D2 that it needs a run, at the plan\'s semester', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  const d1 = await makeStudent({ cohortId: kelas.id, level: 'd1', nim: '26FBS1002' })
  const ganjil = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  await makePackage({ level: 'd2', semester: 2, courseIds: [(await makeCourse('MK202')).id, (await makeCourse('MK203')).id] })
  expect((await gen(cookie, ganjil.id, kelas.id, 1)).status).toBe(200)
  expect((await call(app, 'POST', `/api/terms/${ganjil.id}/close`, { cookie })).status).toBe(200)
  const genap = await makeTerm({ academicYear: 2026, kind: 'genap' })
  expect((await call(app, 'POST', `/api/terms/${genap.id}/activate`, { cookie })).status).toBe(200)
  // Semester 2 is the D1 magang semester: no classes this term
  expect((await studentOf(cookie, d1.profileId)).missingClasses).toBe(0)
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect(d2.missingClasses).toBe(2)
  const plan = await planOf(cookie, genap.id)
  expect(plan).toMatchObject({ programs: ['d2'], proposedSemester: 2, generated: false })
  expect((await (await gen(cookie, genap.id, kelas.id, plan.proposedSemester)).json()).items[0]).toMatchObject({ offeringsCreated: 2, skipped: null })
  expect((await studentOf(cookie, d2.id)).missingClasses).toBe(0)
})

test('a kelas\'s semester stops at the longest program among its students', async () => {
  const cookie = await cookieFor(app)
  const onlyD1 = await makeCohort({ code: 'FBS-26A', intakeYear: 2026 })
  await makeStudent({ cohortId: onlyD1.id, level: 'd1', nim: '26FBS1001' })
  const tooFar = await call(app, 'PATCH', `/api/cohorts/${onlyD1.id}`, { cookie, json: { currentSemester: 3 } })
  expect([tooFar.status, (await tooFar.json()).error.code]).toEqual([400, 'SEMESTER_OUT_OF_RANGE'])
  expect((await call(app, 'PATCH', `/api/cohorts/${onlyD1.id}`, { cookie, json: { currentSemester: 2 } })).status).toBe(200)
  // With no students yet any program may join, so up to D3's last
  const empty = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  expect((await call(app, 'PATCH', `/api/cohorts/${empty.id}`, { cookie, json: { currentSemester: 6 } })).status).toBe(200)
  // Students who joined later don't stop a rename that sends the same semester, as the Ubah kelas form does (SAK-27)
  await makeStudent({ cohortId: empty.id, level: 'd1', nim: '26FBS1002' })
  const renamed = await call(app, 'PATCH', `/api/cohorts/${empty.id}`, { cookie, json: { label: 'FBS-26B baru', currentSemester: 6 } })
  expect(renamed.status).toBe(200)
  const moved = await call(app, 'PATCH', `/api/cohorts/${empty.id}`, { cookie, json: { currentSemester: 5 } })
  expect([moved.status, (await moved.json()).error.code]).toEqual([400, 'SEMESTER_OUT_OF_RANGE'])
})

test('Riwayat kelas lists every kelas of the student\'s programs, newest first, with what ended each', async () => {
  const { kelas, d1, d3, cookie } = await mixed()
  const other = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  const historyOf = async (id: string) => ((await (await call(app, 'GET', `/api/students/${id}/history`, { cookie })).json()).kelas as { cohort: { name: string }; level: string; startedAt: string | null; endedOn: string | null; endedBy: string | null }[])
    .map((k) => [k.cohort.name, k.level, k.endedBy, k.endedOn === null, k.startedAt === null])
  expect((await call(app, 'PATCH', `/api/students/${d1.profileId}`, { cookie, json: { cohortId: other.id } })).status).toBe(200)
  // The kelas written with the entry has no start day: its row's time is when it was entered, not when the student joined
  expect(await historyOf(d1.profileId)).toEqual([['FBS-26B', 'd1', null, true, false], ['FBS-26A', 'd1', 'moved', false, true]])
  // Lanjut program back into kelas A: the D1 entry's kelas ends as Naik program, and the D2 view shows both programs'
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect(await historyOf(d2.id)).toEqual([['FBS-26A', 'd2', null, true, true], ['FBS-26B', 'd1', 'naik_program', false, false], ['FBS-26A', 'd1', 'moved', false, true]])
  await setStatus(d2.id, 'lulus')
  expect((await historyOf(d2.id))[0]).toEqual(['FBS-26A', 'd2', 'lulus', false, true])
  // A kelas whose last student graduated names its graduates, and can't be deleted: their Riwayat kelas names it
  await setStatus(d3.profileId, 'lulus')
  expect(await kelasOf(cookie)).toMatchObject({ programs: [], studentCount: 0, graduateCount: 2 })
  const del = await call(app, 'DELETE', `/api/cohorts/${kelas.id}`, { cookie })
  expect([del.status, (await del.json()).error.code]).toEqual([409, 'COHORT_IN_USE'])
})

test('Riwayat kelas ends a kelas on the day of the Lulus or Naik program that ended it, even when the row was closed later', async () => {
  const { kelas, d1, cookie } = await mixed()
  const other = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  expect((await call(app, 'PATCH', `/api/students/${d1.profileId}`, { cookie, json: { cohortId: other.id } })).status).toBe(200)
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  await setStatus(d2.id, 'lulus')
  // The rows closed three days after their step, as migration 0012 closed the kelas of those already Lulus (and as the
  // practice copy's graduates are, Lulus on an earlier day): each still ends on its step's day; a move on its own day
  await db.update(cohortMemberships).set({ endedAt: sql`${cohortMemberships.endedAt} + interval '3 days'` })
    .where(and(eq(cohortMemberships.studentProfileId, d2.id), sql`${cohortMemberships.endedAt} is not null`))
  await db.update(cohortMemberships).set({ endedAt: sql`${cohortMemberships.endedAt} + interval '3 days'` })
    .where(and(eq(cohortMemberships.studentProfileId, d1.profileId), eq(cohortMemberships.cohortId, other.id)))
  const moved = await db.select({ endedAt: cohortMemberships.endedAt }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, d1.profileId), eq(cohortMemberships.cohortId, kelas.id)))
  const today = witaDate(new Date())
  const history = (await (await call(app, 'GET', `/api/students/${d2.id}/history`, { cookie })).json()).kelas as { cohort: { name: string }; endedBy: string | null; endedOn: string | null }[]
  expect(history.map((k) => [k.cohort.name, k.endedBy, k.endedOn])).toEqual([
    ['FBS-26A', 'lulus', today],
    ['FBS-26B', 'naik_program', today],
    ['FBS-26A', 'moved', witaDate(defined(moved[0]).endedAt!)],
  ])
})

test('the student list filters on no kelas (none), alone or with kelas ids', async () => {
  const { kelas, cookie } = await mixed()
  await makeStudent({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, nim: '26FBS2001' })
  const nims = async (q: string) => ((await (await call(app, 'GET', `/api/students?${q}&sort=nim`, { cookie })).json()).items as { nim: string }[]).map((s) => s.nim)
  expect(await nims('kelas=none')).toEqual(['26FBS2001'])
  expect(await nims(`kelas=none&kelas=${kelas.id}`)).toEqual(['26FBS1001', '26FBS2001', '26FBS3001'])
  expect(await nims(`kelas=${kelas.id}`)).toEqual(['26FBS1001', '26FBS3001'])
})

test('the Kelas facet offers Tanpa kelas with its count', async () => {
  const { cookie } = await mixed()
  await makeStudent({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, nim: '26FBS2001' })
  const kelas = (await studentView(app, '', cookie)).facets.kelas as { value: string; label: string; count: number }[]
  expect(kelas.map((k) => [k.label, k.count])).toEqual([['FBS-26A', 2], ['Tanpa kelas', 1]])
  expect(kelas.at(-1)!.value).toBe('none')
})

test('a row from a semester that ended before the Lanjut program is history, not the later program\'s seat', async () => {
  const { kelas, d1, cookie } = await mixed()
  // Last semester the D1 went Cuti for good: its row there was marked, and that semester is over
  const past = await makeTerm({ academicYear: 2025, kind: 'genap', closed: true })
  const o = firstRow(await db.insert(classOfferings).values({ termId: past.id, cohortId: kelas.id, courseId: (await makeCourse('MK100')).id, semester: 1 }).returning())
  await db.insert(enrollments).values({ studentProfileId: d1.profileId, offeringId: o.id, leftAt: new Date('2026-05-01T00:00:00Z'), leftReason: 'status' })
  expect((await lanjutD2(cookie, d1.profileId, kelas.id)).status).toBe(201)
  const detail = await (await call(app, 'GET', `/api/class-offerings/${o.id}`, { cookie })).json()
  expect(detail.students.map((r: { continuedAs: string | null }) => r.continuedAs)).toEqual([null])
  expect([detail.studentCount, detail.leftCount]).toEqual([0, 1])
})

// The student page's Kelas kuliah: [course, level, left] of the classes a program's history lists
const historyClasses = async (cookie: string, id: string) => ((await (await call(app, 'GET', `/api/students/${id}/history`, { cookie })).json()).classes as { course: { code: string }; level: string; left: boolean; profileId: string }[])
  .map((c) => [c.profileId, c.left])

test('the student page marks a class the student stopped attending as left: another kelas after Lanjut, or the later program on Cuti', async () => {
  const { b, d1, cookie, row, inB } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  expect(row.offeringId).not.toBe(inB.id)
  expect(await historyClasses(cookie, d2.id)).toEqual(expect.arrayContaining([[d2.id, false], [d1.profileId, true]]))
  // The class list of the old kelas's class: left, no seat, the newest program In house (elsewhere)
  const listed = (await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}`, { cookie })).json()).students
  expect(listed.map((s: { left: boolean; continuedAs: string | null; laterStatus: string | null }) => [s.left, s.continuedAs, s.laterStatus])).toEqual([[true, null, 'in_house']])
  expect((await historyClasses(cookie, d2.id)).length).toBe(2)
})

test('the student page keeps a continued seat as attended until the later program goes on Cuti', async () => {
  const { kelas, d1, cookie } = await seatMeetings()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect(await historyClasses(cookie, d2.id)).toEqual([[d1.profileId, false]])
  await setStatus(d2.id, 'cuti')
  expect(await historyClasses(cookie, d2.id)).toEqual([[d1.profileId, true]])
})

test('the class list names the later program\'s status on a continued row: Cuti once the later program is on Cuti', async () => {
  const { kelas, d1, cookie, row } = await seatMeetings()
  const later = async () => ((await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}`, { cookie })).json()).students as { studentProfileId: string; continuedAs: string | null; laterStatus: string | null }[])
    .map((s) => [s.studentProfileId, s.continuedAs, s.laterStatus])
  expect(await later()).toEqual([[d1.profileId, null, null]])
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect(await later()).toEqual([[d1.profileId, 'd2', 'in_house']])
  await setStatus(d2.id, 'cuti')
  expect(await later()).toEqual([[d1.profileId, null, 'cuti']])
})

// Audit 2026-12-09: a closed semester's continued seat is judged on its ends_on, so what the later program does after that
// (Cuti, another kelas) leaves the closed class as it was
test('a closed semester keeps a continued seat whatever the later program does after its ends_on', async () => {
  const { kelas, term, d1, cookie, row } = await seatMeetings()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  await ownerDb.execute(sql`update terms set ends_on = ${dayFrom(0)}, is_active = false, closed_at = now() where id = ${term.id}`)
  const seen = async () => {
    const detail = await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}`, { cookie })).json()
    return [detail.students.map((s: { continuedAs: string | null; laterStatus: string | null }) => [s.continuedAs, s.laterStatus]), detail.studentCount, await historyClasses(cookie, d2.id)]
  }
  const before = await seen()
  expect(before).toEqual([[['d2', 'in_house']], 1, [[d1.profileId, false]]])
  // After the ends_on: Cuti, then another kelas
  await setStatus(d2.id, 'cuti')
  await ownerDb.execute(sql`update status_periods set started_on = ${dayFrom(1)} where student_profile_id = ${d2.id} and current`)
  const other = await makeCohort({ code: 'FBS-26C', intakeYear: 2026 })
  await ownerDb.execute(sql`update cohort_memberships set ended_at = now() + interval '1 day' where student_profile_id = ${d2.id} and ended_at is null`)
  await ownerDb.execute(sql`insert into cohort_memberships (student_profile_id, cohort_id, started_at) values (${d2.id}, ${other.id}, now() + interval '1 day')`)
  expect(await seen()).toEqual(before)
  // Opened again (Buka lagi), the class follows the later program as it is now
  await ownerDb.execute(sql`update terms set closed_at = null where id = ${term.id}`)
  expect((await seen())[0]).toEqual([[null, 'cuti']])
})

// Tutup pressed before the ends_on: the day of Tutup counts, so a Cuti between Tutup and the ends_on changes nothing either
test('a semester closed before its ends_on keeps a continued seat as it was on the day of Tutup', async () => {
  const { kelas, term, d1, cookie, row } = await seatMeetings()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  await ownerDb.execute(sql`update terms set ends_on = ${dayFrom(5)}, is_active = false, closed_at = now() where id = ${term.id}`)
  const seen = async () => ((await (await call(app, 'GET', `/api/class-offerings/${row.offeringId}`, { cookie })).json()).students as { continuedAs: string | null; laterStatus: string | null }[])
    .map((s) => [s.continuedAs, s.laterStatus])
  expect(await seen()).toEqual([['d2', 'in_house']])
  await setStatus(d2.id, 'cuti')
  await ownerDb.execute(sql`update status_periods set started_on = ${dayFrom(1)} where student_profile_id = ${d2.id} and current`)
  expect(await seen()).toEqual([['d2', 'in_house']])
})

test('Nilai mata kuliah heads a semester with the student\'s own kelas\'s semester, not a retake\'s, and tags each row with its program', async () => {
  const { kelas, term, d3, cookie } = await mixed()
  const junior = await makeCohort({ code: 'FBS-27A', intakeYear: 2027 })
  const other = await makeCohort({ code: 'FBS-25A', intakeYear: 2025 })
  const offer = async (termId: string, cohortId: string, code: string, semester: number) =>
    defined((await db.insert(classOfferings).values({ termId, cohortId, courseId: (await makeCourse(code)).id, semester }).returning())[0]).id
  const own = [await offer(term.id, kelas.id, 'MK301', 3), await offer(term.id, kelas.id, 'MK302', 3)]
  const retake = await offer(term.id, junior.id, 'AA101', 1)
  await db.insert(enrollments).values([...own.map((offeringId) => ({ studentProfileId: d3.profileId, offeringId })), { studentProfileId: d3.profileId, offeringId: retake, source: 'manual' as const }])
  // A semester with retakes only: the highest one
  const past = await makeTerm({ academicYear: 2025, kind: 'genap', closed: true })
  await db.insert(enrollments).values([
    { studentProfileId: d3.profileId, offeringId: await offer(past.id, junior.id, 'AA102', 1), source: 'manual' as const },
    { studentProfileId: d3.profileId, offeringId: await offer(past.id, other.id, 'AA201', 2), source: 'manual' as const },
  ])
  const t = (await (await call(app, 'GET', `/api/students/${d3.profileId}/course-nilai`, { cookie })).json()).terms as { termId: string; semester: number; courses: { code: string; level: string }[] }[]
  expect(t.map((x) => [x.termId, x.semester])).toEqual([[past.id, 2], [term.id, 3]])
  expect(defined(t[1]).courses.map((c) => [c.code, c.level])).toEqual([['AA101', 'd3'], ['MK301', 'd3'], ['MK302', 'd3']])
})

test('Nilai mata kuliah lists two programs\' rows of one course in one semester in the order they were made, each with its program', async () => {
  const { b, d1, cookie } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  const t = (await (await call(app, 'GET', `/api/students/${d2.id}/course-nilai`, { cookie })).json()).terms as { courses: { code: string; level: string; counts: boolean }[] }[]
  expect(t.map((x) => x.courses.map((c) => [c.code, c.level, c.counts]))).toEqual([[['MK101', 'd1', false], ['MK101', 'd2', true]]])
})

// StudentCourseNilai.counts is the attempt Luluskan reads: within a semester the later program's row, whichever was made last
test('Nilai mata kuliah counts the row Luluskan reads when the earlier program\'s row of a course in one semester is the newer one', async () => {
  const { b, d1, cookie } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, b.id)).json()
  const score = (v: string) => ({ scoreKehadiran: v, scoreTugas: v, scoreSikap: v, scorePraktik: v, scoreUjian: v })
  // d1's row made after d2's and graded 90; d2's graded 0
  await db.update(enrollments).set({ ...score('90'), createdAt: sql`now() + interval '1 minute'` }).where(eq(enrollments.studentProfileId, d1.profileId))
  await db.update(enrollments).set(score('0')).where(eq(enrollments.studentProfileId, d2.id))
  const t = (await (await call(app, 'GET', `/api/students/${d2.id}/course-nilai`, { cookie })).json()).terms as { courses: { level: string; final: number; counts: boolean }[] }[]
  expect(t.flatMap((x) => x.courses.map((c) => [c.level, c.final, c.counts]))).toEqual([['d2', 0, true], ['d1', 90, false]])
  expect(await courseGaps(db, d2.id)).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: 0 }])
})

test('the student list leaves out who already sits in a class (notInOffering), a continued seat included, and counts the rest', async () => {
  const { kelas, d1, cookie, row, inB } = await twoKelas()
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  const page = async (offeringId: string) => {
    const body = await (await call(app, 'GET', `/api/students?status=in_house&sort=nim&notInOffering=${offeringId}`, { cookie })).json()
    return [(body.items as { nim: string; level: string }[]).map((s) => `${s.nim}/${s.level}`), body.total]
  }
  // The D2 entry sits on the D1 row in A's class; B's D1 student takes MK101 in B's class this term, so not in A's
  // (COURSE_ALREADY_TAKEN); MK101 is in no D3 kurikulum, so the D3 is offered nowhere (COURSE_NOT_IN_KURIKULUM; audit 2026-12-09)
  expect(await page(row.offeringId)).toEqual([[], 0])
  expect(await page(inB.id)).toEqual([['26FBS1001/d2'], 1])
  // Taken out by hand, the seat is offered again (Tambah mahasiswa brings the row back)
  expect((await call(app, 'DELETE', `/api/class-offerings/${row.offeringId}/enrollments/${row.id}`, { cookie })).status).toBe(204)
  expect(await page(row.offeringId)).toEqual([['26FBS1001/d2'], 1])
  expect(d2.level).toBe('d2')
})
