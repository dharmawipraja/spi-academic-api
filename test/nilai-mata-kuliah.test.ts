import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { assertTeaches } from '../src/modules/offerings/service.ts'
import { finalOf } from '../src/modules/offerings/nilai-math.ts'
import { call, cookieFor, createUser, makeCohort, makeCourse, makePackage, makeStudent, makeTerm } from './helpers.ts'
import type { SessionUser } from '../src/types.ts'

const app = createApp()

async function setup() {
  const cohort = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 })
  const course = await makeCourse('MK101')
  await makePackage({ semester: 1, courseIds: [course.id] })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const student = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const cookie = await cookieFor(app)
  return { cohort, course, term, student, cookie }
}

const generate = (cookie: string, termId: string, cohortId: string) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts: [{ cohortId, semester: 1 }] } })

test('class keeps the course weights it was made with', async () => {
  const { cohort, course, term, cookie } = await setup()
  await db.update(courses).set({ weightKehadiran: 20, weightTugas: 10, weightSikap: 10, weightPraktik: 35, weightUjian: 25 }).where(eq(courses.id, course.id))
  const res = await generate(cookie, term.id, cohort.id)
  expect(res.status, await res.clone().text()).toBeLessThan(300)
  await db.update(courses).set({ weightKehadiran: 0, weightTugas: 0, weightSikap: 0, weightPraktik: 50, weightUjian: 50 }).where(eq(courses.id, course.id))
  const [o] = await db.select().from(classOfferings)
  expect([o.weightKehadiran, o.weightTugas, o.weightSikap, o.weightPraktik, o.weightUjian]).toEqual([20, 10, 10, 35, 25])
})

test('insert without weights is filled by the trigger', async () => {
  const { cohort, course, term } = await setup()
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1 }).returning()
  expect([o.weightKehadiran, o.weightTugas, o.weightSikap, o.weightPraktik, o.weightUjian]).toEqual([20, 10, 10, 35, 25])
})

type W = [number, number, number, number, number]
type S = (string | null)[]
const cases: [string, W, S, string | null, boolean | null][] = [
  ['all null', [20, 10, 10, 35, 25], [null, null, null, null, null], null, null],
  ['full marks', [20, 10, 10, 35, 25], ['80', '70', '90', '60', '75'], '71.75', true],
  ['a weighted component null', [20, 10, 10, 35, 25], ['80', '70', '90', null, '75'], null, null],
  ['a weight-0 component null', [0, 0, 0, 50, 50], [null, null, null, '60', '70'], '65.00', true],
  ['all zero', [0, 0, 0, 50, 50], [null, null, null, '0', '0'], '0.00', false],
  ['tiny score is a pass', [100, 0, 0, 0, 0], ['0.5', null, null, null, null], '0.50', true],
  ['tie rounds half up', [50, 50, 0, 0, 0], ['33.33', '33.34', null, null, null], '33.34', true],
]

test.each(cases)('final nilai: %s', async (_n, w, s, final, passed) => {
  const { cohort, course, term, student } = await setup()
  const [o] = await db.insert(classOfferings).values({
    termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1,
    weightKehadiran: w[0], weightTugas: w[1], weightSikap: w[2], weightPraktik: w[3], weightUjian: w[4],
  }).returning({ id: classOfferings.id })
  const [e] = await db.insert(enrollments).values({
    studentProfileId: student.profileId, offeringId: o.id,
    scoreKehadiran: s[0], scoreTugas: s[1], scoreSikap: s[2], scorePraktik: s[3], scoreUjian: s[4],
  }).returning({ id: enrollments.id })
  expect(await finalOf(e.id)).toEqual({ final, passed })
})

test('assertTeaches: staff pass, a dosen only of their own class', async () => {
  const { cohort, course, term } = await setup()
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1 }).returning({ id: classOfferings.id })
  const dosen = { id: (await createUser({ email: 'd@x.id', roles: ['dosen'] })).id, roles: ['dosen'] } as unknown as SessionUser
  await expect(assertTeaches(db, o.id, dosen)).rejects.toMatchObject({ code: 'CLASS_OFFERING_NOT_FOUND' })
  await expect(assertTeaches(db, o.id, { id: dosen.id, roles: ['staf_akademik'] } as unknown as SessionUser)).resolves.toBeUndefined()
})
