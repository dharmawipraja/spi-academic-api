import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classMeetings, classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, createUser, loginAs, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()

// Pimpinan reads Kelas kuliah, its pertemuan, absensi and nilai, and Mitra (owner, 2026-11-30); every change stays with
// Staf Akademik and the class's dosen. Held at Saturday 2026-11-21 WITA, inside a running ganjil 2026, as attendance.test.ts.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-21T12:00:00+08:00') })
})
afterAll(() => {
  vi.useRealTimers()
})

async function setup() {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning())
  const sari = await makeDosen({ name: 'Bu Sari' })
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie: staf, json: { userIds: [sari.id] } })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })).status).toBe(200)
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS1001' })
  const e = firstRow(await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id }).returning({ id: enrollments.id }))
  const meeting = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, '2026-10-05'))))
  return { staf, term, o, sari, s, enrollmentId: e.id, meetingId: meeting.id }
}

test('Pimpinan reads the Kelas kuliah pages, marked read-only, and changes none of them', async () => {
  const { term, o, s, enrollmentId, meetingId } = await setup()
  const cookie = await cookieFor(app, 'pimpinan')
  const get = (path: string) => call(app, 'GET', path, { cookie })

  expect((await get(`/api/class-offerings?termId=${term.id}`)).status).toBe(200)
  expect((await get(`/api/class-offerings/${o.id}`)).status).toBe(200)
  expect((await get(`/api/class-offerings/${o.id}/meetings`)).status).toBe(200)
  expect((await get(`/api/class-offerings/${o.id}/attendance-summary`)).status).toBe(200)
  expect((await get(`/api/class-meetings?termId=${term.id}&from=2026-10-05&to=2026-10-11`)).status).toBe(200)
  // The sheets the dosen fills say they can't be filled here, so the page shows them read-only
  const nilai = await (await get(`/api/class-offerings/${o.id}/nilai`)).json()
  expect([nilai.editable, nilai.readOnlyReason, nilai.rows.length]).toEqual([false, expect.stringContaining('Hanya lihat'), 1])
  const absensi = await (await get(`/api/class-meetings/${meetingId}/attendance`)).json()
  expect([absensi.editable, absensi.readOnlyReason, absensi.students.length]).toEqual([false, expect.stringContaining('Hanya lihat'), 1])

  const write = (method: 'PUT' | 'POST', path: string, json: object) => call(app, method, path, { cookie, json })
  expect((await write('PUT', `/api/class-offerings/${o.id}/nilai`, { rows: [{ enrollmentId, scores: { ujian: 80 } }] })).status).toBe(403)
  expect((await write('PUT', `/api/class-meetings/${meetingId}/attendance`, { statuses: [{ studentProfileId: s.profileId, status: 'hadir' }] })).status).toBe(403)
  expect((await write('PUT', `/api/class-offerings/${o.id}/lecturers`, { userIds: [] })).status).toBe(403)
  expect((await write('POST', `/api/class-offerings/${o.id}/cancel`, {})).status).toBe(403)
})

test('a Pimpinan who also teaches reads every class but writes only to their own', async () => {
  const { staf, o, s, enrollmentId, meetingId } = await setup()
  const both = await createUser({ name: 'Pak Ketua', roles: ['pimpinan', 'dosen'] })
  const cookie = await loginAs(app, both)
  // Not their class: read-only, and a write is refused as for any dosen
  expect((await (await call(app, 'GET', `/api/class-offerings/${o.id}/nilai`, { cookie })).json()).editable).toBe(false)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/nilai`, { cookie, json: { rows: [{ enrollmentId, scores: { ujian: 80 } }] } })).status).toBe(404)
  expect((await call(app, 'PUT', `/api/class-meetings/${meetingId}/attendance`, { cookie, json: { statuses: [{ studentProfileId: s.profileId, status: 'hadir' }] } })).status).toBe(404)
  // Once they teach it, they fill it like its dosen
  const dosen = await makeDosen({ name: 'Bu Sari 2' })
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie: staf, json: { userIds: [both.id, dosen.id] } })).status).toBe(200)
  expect((await (await call(app, 'GET', `/api/class-offerings/${o.id}/nilai`, { cookie })).json()).editable).toBe(true)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/nilai`, { cookie, json: { rows: [{ enrollmentId, scores: { ujian: 80 } }] } })).status).toBe(200)
})

test('Pimpinan reads Mitra but doesn\'t add or change one', async () => {
  const cookie = await cookieFor(app, 'pimpinan')
  expect((await call(app, 'GET', '/api/partners', { cookie })).status).toBe(200)
  expect((await call(app, 'POST', '/api/partners', { cookie, json: { name: 'Hotel Baru', type: 'hotel', startDate: '2026-01-01', endDate: '2027-01-01' } })).status).toBe(403)
})
