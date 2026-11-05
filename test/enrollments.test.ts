import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { enrollments } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm } from './helpers.ts'

const app = createApp()
const gen = (cookie: string, termId: string, cohortId: string) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts: [{ cohortId, semester: 1 }] } })
const slot = { day: 2, startsAt: '08:00', endsAt: '10:00', room: 'R1' }

async function setup() {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A' })
  const b = await makeCohort({ intakeYear: 2025, label: 'A' })
  const k1 = await makeCourse('MK101', 3)
  const k2 = await makeCourse('MK102', 2)
  await makePackage({ semester: 1, courseIds: [k1.id, k2.id] })
  const sA = await makeStudent({ cohortId: a.id, nim: '26FBS2001' })
  const sB = await makeStudent({ cohortId: b.id, nim: '25FBS2001' })
  const cookie = await cookieFor(app)
  await gen(cookie, term.id, a.id)
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const offeringOf = async (code: string, cohortId = a.id) => {
    const res = await call(app, 'GET', `/api/class-offerings?termId=${term.id}&cohortId=${cohortId}`, { cookie })
    return (await res.json()).items.find((o: { course: { code: string } }) => o.course.code === code).id as string
  }
  const m1 = await offeringOf('MK101')
  const m2 = await offeringOf('MK102')
  await call(app, 'PUT', `/api/class-offerings/${m1}/lecturers`, { cookie, json: { userIds: [dosen.id] } })
  await call(app, 'PUT', `/api/class-offerings/${m1}/slots`, { cookie, json: { slots: [slot] } })
  return { term, a, b, sA, sB, cookie, dosen, m1, m2, offeringOf }
}
const enroll = (cookie: string, offeringId: string, studentProfileId: string) =>
  call(app, 'POST', `/api/class-offerings/${offeringId}/enrollments`, { cookie, json: { studentProfileId } })
const audits = (action: string) => db.select().from(auditLogs).where(eq(auditLogs.action, action))

test('staff can add a retake student from another kelas, once', async () => {
  const { m1, sB, cookie } = await setup()
  const res = await enroll(cookie, m1, sB.profileId)
  expect(res.status).toBe(201)
  expect((await res.json()).students).toContainEqual(expect.objectContaining({ nim: '25FBS2001', cohortName: 'FBS D2 2025 A' }))
  const again = await enroll(cookie, m1, sB.profileId)
  expect(again.status).toBe(409)
  expect((await again.json()).error).toEqual({ code: 'ALREADY_ENROLLED', message: 'Mahasiswa sudah terdaftar di kelas kuliah ini' })
  const [created] = await audits('enrollment.created')
  const [row] = await db.select().from(enrollments).where(eq(enrollments.studentProfileId, sB.profileId))
  expect(created).toMatchObject({ entityType: 'enrollment', entityId: row.id })
  expect(await audits('enrollment.created')).toHaveLength(1)
})

test('a student cannot hold two offerings of one course in one term', async () => {
  const { term, b, m1, sB, cookie } = await setup()
  await gen(cookie, term.id, b.id)
  const res = await enroll(cookie, m1, sB.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'COURSE_ALREADY_TAKEN', message: 'Mahasiswa sudah mengambil mata kuliah ini di semester ini' })
})

test('only studying students can be added', async () => {
  const { b, m1, cookie } = await setup()
  const cuti = await makeStudent({ cohortId: b.id, nim: '25FBS2002', status: 'cuti' })
  const res = await enroll(cookie, m1, cuti.profileId)
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'STUDENT_NOT_STUDYING', message: 'Mahasiswa tidak berstatus In house' })
  const missing = await enroll(cookie, m1, crypto.randomUUID())
  expect(missing.status).toBe(404)
  expect((await missing.json()).error.code).toBe('STUDENT_NOT_FOUND')
  expect((await enroll(cookie, crypto.randomUUID(), cuti.profileId)).status).toBe(404)
})

test('two adds for one student at once leave a single enrollment', async () => {
  const { m1, sB, cookie } = await setup()
  const res = await Promise.all([1, 2].map(() => enroll(cookie, m1, sB.profileId)))
  expect(res.map((r) => r.status).sort()).toEqual([201, 409])
})

test('removing an enrollment needs the matching offering', async () => {
  const { m1, m2, sA, cookie } = await setup()
  const [e] = await db.select().from(enrollments).where(eq(enrollments.studentProfileId, sA.profileId)).limit(1)
  const wrong = await call(app, 'DELETE', `/api/class-offerings/${e.offeringId === m1 ? m2 : m1}/enrollments/${e.id}`, { cookie })
  expect(wrong.status).toBe(404)
  expect((await wrong.json()).error).toEqual({ code: 'ENROLLMENT_NOT_FOUND', message: 'Data KRS tidak ditemukan' })
  expect((await call(app, 'DELETE', `/api/class-offerings/${e.offeringId}/enrollments/${e.id}`, { cookie })).status).toBe(204)
  expect(await audits('enrollment.deleted')).toEqual([expect.objectContaining({ entityType: 'enrollment', entityId: e.id })])
  expect(await db.select().from(enrollments).where(eq(enrollments.id, e.id))).toHaveLength(0)
})

test('a student sees their own KRS for the active term only', async () => {
  const { term, a, sA, sB, cookie } = await setup()
  const krs = (s: { email: string; password: string }) => loginAs(app, s).then((c) => call(app, 'GET', '/api/me/krs', { cookie: c }))
  const res = await krs(sA)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    term: { id: term.id, name: 'Ganjil 2027/2028' },
    items: [
      { offeringId: expect.any(String), course: { code: 'MK101', name: 'Mata Kuliah MK101', sks: 3 }, cohortName: 'FBS D2 2026 A', lecturers: ['Bu Sari'], slots: [slot] },
      { offeringId: expect.any(String), course: { code: 'MK102', name: 'Mata Kuliah MK102', sks: 2 }, cohortName: 'FBS D2 2026 A', lecturers: [], slots: [] },
    ],
    totalSks: 5,
  })
  expect(await (await krs(sB)).json()).toMatchObject({ items: [], totalSks: 0 })

  // an enrollment in another term does not show
  const past = await makeTerm({ academicYear: 2026, kind: 'genap' })
  await gen(cookie, past.id, a.id)
  expect((await (await krs(sA)).json()).items).toHaveLength(2)

  await db.update(terms).set({ isActive: false })
  expect(await (await krs(sA)).json()).toEqual({ term: null, items: [], totalSks: 0 })
})

test('a lecturer sees only the active term classes they teach', async () => {
  const { dosen, m1 } = await setup()
  const res = await call(app, 'GET', '/api/me/teaching', { cookie: await loginAs(app, dosen) })
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.items).toHaveLength(1)
  expect(body.items[0]).toMatchObject({ id: m1, course: { code: 'MK101' }, slots: [slot], studentCount: 1 })
  const other = await makeDosen()
  expect(await (await call(app, 'GET', '/api/me/teaching', { cookie: await loginAs(app, other) })).json()).toMatchObject({ items: [] })
})

test('the me routes are role-bound', async () => {
  await setup()
  expect((await call(app, 'GET', '/api/me/krs', { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/teaching', { cookie: await cookieFor(app, 'mahasiswa') })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/krs')).status).toBe(401)
})
