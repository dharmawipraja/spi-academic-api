// Pulihkan (restoring a cancelled class) once brought back every row it had, even of a student no longer In house
import { and, eq, isNull, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeCohort, makeCourse, makePackage, makeStudent, makeTerm, ownerDb, setStatus } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

test('Pulihkan doesn\'t put back into the class a student who went on Cuti or changed kelas while it was cancelled', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026 })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS2001' })
  const cookie = await cookieFor(app)
  await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
  const o = firstRow(await db.select().from(classOfferings))
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit' } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
  // Still on the list, marked as left, and back in the class once they return
  const list = async () => (await (await call(app, 'GET', `/api/class-offerings/${o.id}`, { cookie })).json()).students.map((x: { left: boolean }) => x.left)
  expect(await list()).toEqual([true])
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'in_house' } })).status).toBe(200)
  expect(await list()).toEqual([false])

  // One who changes kelas while it is cancelled is off its list once it is back
  const b = await makeCohort({ intakeYear: 2026, code: 'FBS-26B' })
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: b.id } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  expect(await list()).toEqual([])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('Pulihkan puts into the class a student who joined the kelas while it was cancelled; one taken out by hand stays out', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026 })
  const other = await makeCohort({ intakeYear: 2026, code: 'FBS-26B' })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id] })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS2001' })
  const out = await makeStudent({ cohortId: kelas.id, nim: '26FBS2002' })
  const mover = await makeStudent({ cohortId: other.id, nim: '26FBS2003' })
  const cookie = await cookieFor(app)
  await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
  const o = firstRow(await db.select().from(classOfferings).innerJoin(courses, eq(courses.id, classOfferings.courseId)).where(eq(courses.code, 'MK101')).then((r) => r.map((x) => x.class_offerings)))
  const own = firstRow(await db.select().from(enrollments).where(and(eq(enrollments.offeringId, o.id), eq(enrollments.studentProfileId, out.profileId))))
  expect((await call(app, 'DELETE', `/api/class-offerings/${o.id}/enrollments/${own.id}`, { cookie })).status).toBe(204)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  // Into the kelas while MK101 is cancelled: a kelas move and a new student
  expect((await call(app, 'PATCH', `/api/students/${mover.profileId}`, { cookie, json: { cohortId: kelas.id } })).status).toBe(200)
  const fresh = await makeStudent({ cohortId: kelas.id, nim: '26FBS2004' })
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  const inClass = (await db.select().from(enrollments).where(and(eq(enrollments.offeringId, o.id), isNull(enrollments.leftReason)))).map((r) => r.studentProfileId).sort()
  expect(inClass).toEqual([s.profileId, mover.profileId, fresh.profileId].sort())
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('Batalkan then Pulihkan keeps the day a student left the class, so absensi doesn\'t list them again for the days in between', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026 })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS2001' })
  const cookie = await cookieFor(app)
  await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
  const o = firstRow(await db.select().from(classOfferings))
  await setStatus(s.profileId, 'cuti')
  const leftAt = new Date('2026-09-01T00:00:00+08:00')
  await ownerDb.update(enrollments).set({ leftAt, leftReason: 'status' }).where(eq(enrollments.studentProfileId, s.profileId))
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  expect(defined((await db.select().from(enrollments))[0]).leftAt).toEqual(leftAt)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  expect((await db.select({ leftAt: enrollments.leftAt, leftReason: enrollments.leftReason }).from(enrollments))).toEqual([{ leftAt, leftReason: 'status' }])
})

test('Pulihkan of the new kelas\'s class carries the nilai a student who moved in meanwhile had in the course', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026 })
  const b = await makeCohort({ intakeYear: 2026, code: 'FBS-26B' })
  const mk = await makeCourse('MK101')
  await makePackage({ semester: 1, courseIds: [mk.id] })
  const s = await makeStudent({ cohortId: a.id, nim: '26FBS2001' })
  await makeStudent({ cohortId: b.id, nim: '26FBS2002' })
  const cookie = await cookieFor(app)
  for (const k of [a, b]) await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: k.id, semester: 1 }] } })
  const inB = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, b.id)))
  await db.update(enrollments).set({ scoreUjian: '75', scoreTugas: '80' }).where(eq(enrollments.studentProfileId, s.profileId))
  expect((await call(app, 'POST', `/api/class-offerings/${inB.id}/cancel`, { cookie })).status).toBe(200)
  // B's class is cancelled, so the nilai have nowhere to go: staff say yes to that (SAK-115)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: b.id, leaveNilai: [mk.id] } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${inB.id}/restore`, { cookie })).status).toBe(200)
  const rows = await db.select({ offeringId: enrollments.offeringId, leftReason: enrollments.leftReason, ujian: enrollments.scoreUjian, tugas: enrollments.scoreTugas })
    .from(enrollments).where(and(eq(enrollments.studentProfileId, s.profileId), isNull(enrollments.leftReason)))
  expect(rows).toEqual([{ offeringId: inB.id, leftReason: null, ujian: '75.00', tugas: '80.00' }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('Pulihkan dates a student who left while the class was cancelled from the day they left, not from Batalkan', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026 })
  await makePackage({ semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS2001', statusSince: '2026-08-01' })
  const mover = await makeStudent({ cohortId: kelas.id, nim: '26FBS2002', statusSince: '2026-08-01' })
  const other = await makeCohort({ intakeYear: 2026, code: 'FBS-26B' })
  const cookie = await cookieFor(app)
  await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 1 }] } })
  const o = firstRow(await db.select().from(classOfferings))
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  // Pulihkan tells a row Batalkan marked by its left_at being the very moment of the cancel, to the microsecond
  expect(await db.execute(sql`select count(*)::int as n from enrollments e join class_offerings o on o.id = e.offering_id where e.left_at = o.cancelled_at`)).toMatchObject([{ n: 2 }])
  // Batalkan on 1 September, the Cuti from the 10th: absensi of the meetings in between has to list them
  await ownerDb.execute(sql`update class_offerings set cancelled_at = '2026-09-01 02:00:00.123456+00'`)
  await ownerDb.execute(sql`update enrollments set left_at = '2026-09-01 02:00:00.123456+00'`)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusSince: '2026-09-10', statusReason: 'Sakit' } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${mover.profileId}`, { cookie, json: { cohortId: other.id } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie })).status).toBe(200)
  const left = async (profileId: string) => db.select({ leftAt: enrollments.leftAt, leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.studentProfileId, profileId))
  expect(await left(s.profileId)).toEqual([{ leftAt: new Date('2026-09-10T00:00:00+08:00'), leftReason: 'status' }])
  // A kelas change counts from the moment it was saved, as in a class that runs
  const { endedAt } = firstRow(await db.select({ endedAt: cohortMemberships.endedAt }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, mover.profileId), eq(cohortMemberships.cohortId, kelas.id))))
  expect(await left(mover.profileId)).toEqual([{ leftAt: endedAt, leftReason: 'moved' }])
})
