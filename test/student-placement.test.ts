import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, loginAs, makeDosen, makeStudent } from './helpers.ts'

const app = createApp()
const fbs = { jurusan: 'FBS', level: 'd1' as const }
const placementOf = async (id: string) =>
  (await db.select({ ojtPlace: studentProfiles.ojtPlace, supervisorId: studentProfiles.supervisorId }).from(studentProfiles).where(eq(studentProfiles.id, id)))[0]
const statusOf = async (id: string) => (await db.select({ status: studentProfiles.status }).from(studentProfiles).where(eq(studentProfiles.id, id)))[0].status
const audits = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))
const staffPlace = async (body: unknown, cookie?: string) => call(app, 'POST', '/api/students/bulk-placement', { cookie: cookie ?? (await cookieFor(app)), json: body })

test('Staf Akademik sets the tempat OJT and pembimbing of the picked students, auditing only what changed', async () => {
  const dosen = await makeDosen()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training' })
  const b = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training', ojtPlace: 'Hotel Mulia' })
  const c = await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training' })

  const res = await staffPlace({ target: { ids: [a.profileId, b.profileId] }, ojtPlace: '  Hotel Mulia ', supervisorId: dosen.id })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 2 })
  expect(await placementOf(a.profileId)).toEqual({ ojtPlace: 'Hotel Mulia', supervisorId: dosen.id })
  expect(await placementOf(b.profileId)).toEqual({ ojtPlace: 'Hotel Mulia', supervisorId: dosen.id })
  expect(await placementOf(c.profileId)).toEqual({ ojtPlace: null, supervisorId: null })
  const rows = await audits()
  expect(rows).toHaveLength(2)
  const ofB = rows.find((r) => r.entityId === b.profileId)!
  expect(ofB.before).toEqual({ supervisorId: null })
  expect(ofB.after).toEqual({ supervisorId: dosen.id })
})

test('a field left out stays, null clears it, and a filter picks every match', async () => {
  const dosen = await makeDosen()
  const training = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', ojtPlace: 'Hotel A', supervisorId: dosen.id })
  const inHouse = await makeStudent({ nim: '26FBS1002', ...fbs, ojtPlace: 'Hotel B' })

  const res = await staffPlace({ target: { filter: { status: ['training'] } }, ojtPlace: null })
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await placementOf(training.profileId)).toEqual({ ojtPlace: null, supervisorId: dosen.id })
  expect(await placementOf(inHouse.profileId)).toEqual({ ojtPlace: 'Hotel B', supervisorId: null })
})

test('the pembimbing must be an active dosen, and the body must change something', async () => {
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training' })
  const notDosen = await makeDosen({ isActive: false })
  const res = await staffPlace({ target: { ids: [a.profileId] }, supervisorId: notDosen.id })
  expect(res.status).toBe(400)
  expect((await res.json()).error.code).toBe('NOT_A_LECTURER')
  expect((await staffPlace({ target: { ids: [a.profileId] } })).status).toBe(422)
  expect(await audits()).toHaveLength(0)
})

test('starting magang places In house students and makes them Training, in one audited change', async () => {
  const dosen = await makeDosen()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const onLeave = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'cuti' })
  const res = await staffPlace({ target: { ids: [a.profileId, onLeave.profileId] }, ojtPlace: 'Hotel A', supervisorId: dosen.id, startTraining: true })
  expect(res.status).toBe(200)
  // Only In house students start magang; the one on Cuti is skipped
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await statusOf(a.profileId)).toBe('training')
  expect(await placementOf(a.profileId)).toEqual({ ojtPlace: 'Hotel A', supervisorId: dosen.id })
  expect(await statusOf(onLeave.profileId)).toBe('cuti')
  expect(await placementOf(onLeave.profileId)).toEqual({ ojtPlace: null, supervisorId: null })
  const [row] = await audits()
  expect(row.before).toEqual({ status: 'in_house', ojtPlace: null, supervisorId: null })
  expect(row.after).toEqual({ status: 'training', ojtPlace: 'Hotel A', supervisorId: dosen.id })
})

test('starting magang needs both a tempat OJT and a pembimbing', async () => {
  const dosen = await makeDosen()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const ids = [a.profileId]
  expect((await staffPlace({ target: { ids }, ojtPlace: 'Hotel A', startTraining: true })).status).toBe(422)
  expect((await staffPlace({ target: { ids }, ojtPlace: 'Hotel A', supervisorId: null, startTraining: true })).status).toBe(422)
  expect((await staffPlace({ target: { ids }, ojtPlace: '  ', supervisorId: dosen.id, startTraining: true })).status).toBe(422)
  expect(await statusOf(a.profileId)).toBe('in_house')
})

test('the student list filters and counts students without a pembimbing', async () => {
  const dosen = await makeDosen({ name: 'Bu Sari' })
  await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', supervisorId: dosen.id })
  const none = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training' })
  const res = await call(app, 'GET', '/api/students?supervisor=none', { cookie: await cookieFor(app) })
  const page = await res.json()
  expect(page.items.map((s: { id: string }) => s.id)).toEqual([none.profileId])
  expect(page.facets.supervisor).toEqual([
    { value: 'none', label: 'Belum ada', count: 1 },
    { value: dosen.id, label: 'Bu Sari', count: 1 },
  ])
})

test('a dosen lists only their own students in Training, without payment data', async () => {
  const me = await makeDosen()
  const other = await makeDosen()
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, name: 'Ayu', status: 'training', supervisorId: me.id, ojtPlace: 'Hotel A' })
  await makeStudent({ nim: '26FBS1002', ...fbs, status: 'in_house', supervisorId: me.id })
  await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', supervisorId: other.id })

  const res = await call(app, 'GET', '/api/me/supervised-students', { cookie: await loginAs(app, me) })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    items: [{ id: mine.profileId, nim: '26FBS1001', name: 'Ayu', jurusan: { code: 'FBS', name: 'F&B Service + Bar & Barista' }, ojtPlace: 'Hotel A' }],
  })
})

test('a dosen changes only the tempat OJT of their own students in Training', async () => {
  const me = await makeDosen()
  const other = await makeDosen()
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', supervisorId: me.id })
  const mineInHouse = await makeStudent({ nim: '26FBS1002', ...fbs, supervisorId: me.id })
  const theirs = await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', supervisorId: other.id })
  const cookie = await loginAs(app, me)

  // supervisorId is not part of the dosen's body, so it is dropped
  const body = { ids: [mine.profileId, mineInHouse.profileId, theirs.profileId], ojtPlace: 'Hotel B', supervisorId: other.id }
  const res = await call(app, 'POST', '/api/me/supervised-students/bulk-placement', { cookie, json: body })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await placementOf(mine.profileId)).toEqual({ ojtPlace: 'Hotel B', supervisorId: me.id })
  expect(await placementOf(mineInHouse.profileId)).toEqual({ ojtPlace: null, supervisorId: me.id })
  expect(await placementOf(theirs.profileId)).toEqual({ ojtPlace: null, supervisorId: other.id })
})

test('only Staf Akademik places students, and only a dosen has supervised students', async () => {
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training' })
  const dosen = await cookieFor(app, 'dosen')
  const staf = await cookieFor(app)
  expect((await staffPlace({ target: { ids: [a.profileId] }, ojtPlace: 'Hotel A' }, dosen)).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/supervised-students', { cookie: staf })).status).toBe(403)
  expect((await call(app, 'POST', '/api/me/supervised-students/bulk-placement', { cookie: staf, json: { ids: [a.profileId], ojtPlace: 'Hotel A' } })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/supervised-students', { cookie: await cookieFor(app, 'mahasiswa') })).status).toBe(403)
})
