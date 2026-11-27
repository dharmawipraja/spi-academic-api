// A kelas mixes programs (SPI, 2026-11-27): it belongs to a jurusan and an intake, not a program. Its classes come from the
// kurikulum of every program studying in it, and each student sits only in the classes of their own program's kurikulum.
import { and, eq, isNull } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { checkData } from '../src/db/invariants.ts'
import { call, cookieFor, jurusanId, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, ownerDb } from './helpers.ts'

const app = createApp()
const broken = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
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
  const base = { name: 'Ayu', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, gender: 'p', phone: '081234567890', cohortId: kelas.id }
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
  const base = { name: 'Budi', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, gender: 'l', phone: '081234567890', cohortId: kelas.id }
  const late = await (await call(app, 'POST', '/api/students', { cookie, json: { ...base, nim: '26FBS3002', level: 'd3' } })).json()
  expect(await codesOf(late.id)).toEqual(['MK101', 'MK103'])
  const d2 = await (await call(app, 'POST', '/api/students', { cookie, json: { ...base, nim: '26FBS2002', level: 'd2' } })).json()
  expect(await codesOf(d2.id)).toEqual([])
  expect((await call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json: { level: 'd3' } })).status).toBe(200)
  expect(await codesOf(d2.id)).toEqual(['MK101', 'MK103'])
})

test('after D1\'s two semesters only the longer programs get classes', async () => {
  const { kelas, term, d1, d3, cookie } = await mixed()
  await makePackage({ level: 'd3', semester: 3, courseIds: [(await makeCourse('MK301')).id] })
  const res = await gen(cookie, term.id, kelas.id, 3)
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 1, skipped: null })
  expect(await codesOf(d1.profileId)).toEqual([])
  expect(await codesOf(d3.profileId)).toEqual(['MK301'])

  // A kelas of D1 students only stops at semester 2, and one with no students has nothing to take classes from
  const onlyD1 = await makeCohort({ code: 'FBS-26B', intakeYear: 2026 })
  await makeStudent({ cohortId: onlyD1.id, level: 'd1', nim: '26FBS1002' })
  expect((await (await gen(cookie, term.id, onlyD1.id, 3)).json()).items[0].skipped).toBe('Semester melebihi jumlah semester program')
  const empty = await makeCohort({ code: 'FBS-26C', intakeYear: 2026 })
  expect((await (await gen(cookie, term.id, empty.id, 1)).json()).items[0].skipped).toBe('Kelas ini belum punya mahasiswa')
})

test('the plan names a program whose kurikulum is empty, though another program\'s is filled', async () => {
  const { term, cookie } = await mixed()
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  expect(await planOf(cookie, term.id)).toMatchObject({ programs: ['d1', 'd3'], emptyPrograms: ['d3'], packageCourses: 1 })
  await makePackage({ level: 'd3', semester: 1, courseIds: [(await makeCourse('MK102')).id] })
  expect(await planOf(cookie, term.id)).toMatchObject({ emptyPrograms: [], packageCourses: 2 })
})

const lanjutD2 = async (cookie: string, profileId: string, cohortId: string) =>
  call(app, 'POST', `/api/students/${profileId}/continue`, { cookie, json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2026, angkatan: 26, cohortId } })

test('a D1 student who continues to D2 can stay in their kelas, keeping its intake year, and Urungkan puts them back', async () => {
  const { kelas, d1, cookie } = await mixed()
  const res = await lanjutD2(cookie, d1.profileId, kelas.id)
  expect(res.status).toBe(201)
  const d2 = await res.json()
  expect(d2.cohort.id).toBe(kelas.id)
  expect(await broken()).toEqual([])
  expect((await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie })).status).toBe(200)
  const back = await (await call(app, 'GET', `/api/students/${d1.profileId}`, { cookie })).json()
  expect(back.cohort.id).toBe(kelas.id)
  expect(await broken()).toEqual([])
})

test('staying in the kelas, the D2 entry takes the class D1 and D2 share, and the D1 entry leaves it', async () => {
  const { kelas, term, d1, cookie } = await mixed()
  const mk = await makeCourse('MK101')
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk.id] })
  await gen(cookie, term.id, kelas.id, 1)
  expect(await codesOf(d1.profileId)).toEqual(['MK101'])
  const d2 = await (await lanjutD2(cookie, d1.profileId, kelas.id)).json()
  expect([await codesOf(d2.id), await codesOf(d1.profileId)]).toEqual([['MK101'], []])
  expect(await broken()).toEqual([])
  // As before mixed kelas: once the new program has classes, Urungkan lanjut program is refused
  const undo = await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie })
  expect([undo.status, (await undo.json()).error.code]).toEqual([409, 'CONTINUE_IN_USE'])
})
