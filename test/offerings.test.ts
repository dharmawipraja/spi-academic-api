import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeCohort, makeCourse, makePackage, makeStudent, makeTerm } from './helpers.ts'

const app = createApp()
const gen = (cookie: string, termId: string, cohorts: { cohortId: string; semester: number }[]) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts } })

async function setup() {
  const cohort = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 })
  const k1 = await makeCourse('MK101')
  const k2 = await makeCourse('MK102')
  await makePackage({ semester: 1, courseIds: [k1.id, k2.id] })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const s1 = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  return { cohort, k1, k2, term, s1, cookie: await cookieFor(app) }
}

test('the plan proposes the current semester before a cohort has any classes', async () => {
  const { cohort, term, cookie } = await setup()
  const res = await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })
  expect((await res.json()).items).toEqual([{
    cohort: { id: cohort.id, name: 'FBS D2 2026 A' }, level: 'd2', activeStudents: 1,
    currentSemester: 1, proposedSemester: 1, maxSemester: 4, generated: false, packageCourses: 2,
  }])
})

test('generating creates an offering per package course and enrolls only studying members', async () => {
  const { cohort, term, s1, cookie } = await setup()
  await makeStudent({ cohortId: cohort.id, nim: '26FBS2002', status: 'cuti' })
  const moved = await makeStudent({ cohortId: cohort.id, nim: '26FBS2003' })
  await db.update(cohortMemberships).set({ endedAt: new Date() }).where(eq(cohortMemberships.studentProfileId, moved.profileId))
  const res = await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  expect(await res.json()).toEqual({ items: [{ cohort: { id: cohort.id, name: 'FBS D2 2026 A' }, semester: 1, offeringsCreated: 2, enrollmentsCreated: 2, skipped: null }] })
  const rows = await db.select().from(enrollments)
  expect(rows.map((r) => r.studentProfileId)).toEqual([s1.profileId, s1.profileId])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.generated'))).toHaveLength(1)
})

test('running it again adds only what is missing', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  const [pkg] = await db.select().from(curriculumPackages)
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: (await makeCourse('MK103')).id })
  await makeStudent({ cohortId: cohort.id, nim: '26FBS2004' })
  const res = await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 4, skipped: null })
  expect(await db.select().from(classOfferings)).toHaveLength(3)
  expect(await db.select().from(enrollments)).toHaveLength(6)
})

test('after classes in an earlier term the plan proposes the next semester, and generating saves it', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await makePackage({ semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const genap = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const plan = await (await call(app, 'GET', `/api/class-offerings/plan?termId=${genap.id}`, { cookie })).json()
  expect(plan.items[0]).toMatchObject({ currentSemester: 1, proposedSemester: 2, generated: false, packageCourses: 1 })
  await gen(cookie, genap.id, [{ cohortId: cohort.id, semester: 2 }])
  expect((await db.select().from(cohorts).where(eq(cohorts.id, cohort.id)))[0].currentSemester).toBe(2)
})

test('a cohort without a package, or past its last semester, is skipped and keeps its semester', async () => {
  const { cohort, term, cookie } = await setup()
  const items = (await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 3 }])).json()).items
  expect(items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0, skipped: 'Paket kurikulum semester 3 belum ada' })
  expect((await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 5 }])).json()).items[0].skipped).toBe('Semester melebihi jumlah semester jenjang')
  expect((await db.select().from(cohorts).where(eq(cohorts.id, cohort.id)))[0].currentSemester).toBe(1)
})

test('switching an already generated cohort to another semester in the same term is skipped', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await makePackage({ semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const items = (await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 2 }])).json()).items
  expect(items[0].skipped).toBe('Kelas kuliah semester ini sudah dibuat untuk semester 1. Hapus dulu untuk mengganti semester.')
  expect(await db.select().from(classOfferings)).toHaveLength(2)
})

test('two staff generating at the same moment get no duplicates and no error', async () => {
  const { cohort, term, cookie } = await setup()
  const res = await Promise.all([1, 2].map(() => gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])))
  expect(res.map((r) => r.status)).toEqual([200, 200])
  expect(await db.select().from(classOfferings)).toHaveLength(2)
  expect(await db.select().from(enrollments)).toHaveLength(2)
})

test('bad requests: unknown term or cohort is a 404, a repeated cohort is a 422, other roles get 403', async () => {
  const { cohort, term, cookie } = await setup()
  expect((await gen(cookie, crypto.randomUUID(), [{ cohortId: cohort.id, semester: 1 }])).status).toBe(404)
  expect((await gen(cookie, term.id, [{ cohortId: crypto.randomUUID(), semester: 1 }])).status).toBe(404)
  expect((await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }, { cohortId: cohort.id, semester: 1 }])).status).toBe(422)
  expect((await gen(cookie, term.id, [])).status).toBe(422)
  const dosen = await cookieFor(app, 'dosen')
  expect((await gen(dosen, term.id, [{ cohortId: cohort.id, semester: 1 }])).status).toBe(403)
  expect((await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie: dosen })).status).toBe(403)
})

test('a semester, kelas or course that classes point at cannot be deleted', async () => {
  const { cohort, k2, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await db.delete(curriculumPackageCourses).where(eq(curriculumPackageCourses.courseId, k2.id))
  for (const path of [`/api/terms/${term.id}`, `/api/cohorts/${cohort.id}`, `/api/courses/${k2.id}`]) {
    expect((await call(app, 'DELETE', path, { cookie })).status).toBe(409)
  }
  expect((await (await call(app, 'DELETE', `/api/terms/${term.id}`, { cookie })).json()).error.code).toBe('TERM_IN_USE')
})

test('a past term keeps the semester it was generated for, and never moves the cohort backwards', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await makePackage({ semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const genap = await makeTerm({ academicYear: 2027, kind: 'genap' })
  await gen(cookie, genap.id, [{ cohortId: cohort.id, semester: 2 }])
  const current = async () => (await db.select().from(cohorts).where(eq(cohorts.id, cohort.id)))[0].currentSemester
  expect(await current()).toBe(2)
  const plan = await (await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })).json()
  expect(plan.items[0]).toMatchObject({ proposedSemester: 1, generated: true, packageCourses: 2 })
  expect((await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])).json()).items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0, skipped: null })
  expect(await current()).toBe(2)
  expect((await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 2 }])).json()).items[0].skipped).toBe('Kelas kuliah semester ini sudah dibuat untuk semester 1. Hapus dulu untuk mengganti semester.')
  const old = await makeTerm({ academicYear: 2026, kind: 'genap' })
  await gen(cookie, old.id, [{ cohortId: cohort.id, semester: 1 }])
  expect(await current()).toBe(2)
})
