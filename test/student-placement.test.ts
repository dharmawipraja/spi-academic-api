import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, loginAs, makeDosen, makePartner, makeStudent } from './helpers.ts'

const app = createApp()
const fbs = { jurusan: 'FBS', level: 'd1' as const }
const placementOf = async (id: string) =>
  (await db.select({ ojtPartnerId: studentProfiles.ojtPartnerId, supervisorId: studentProfiles.supervisorId }).from(studentProfiles).where(eq(studentProfiles.id, id)))[0]
const statusOf = async (id: string) => (await db.select({ status: studentProfiles.status }).from(studentProfiles).where(eq(studentProfiles.id, id)))[0].status
const audits = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))
const staffPlace = async (body: unknown, cookie?: string) => call(app, 'POST', '/api/students/bulk-placement', { cookie: cookie ?? (await cookieFor(app)), json: body })

test('Staf Akademik sets the tempat OJT and pembimbing of the picked students, auditing only what changed', async () => {
  const dosen = await makeDosen()
  const mulia = await makePartner('Hotel Mulia')
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training' })
  const b = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'training', ojtPartnerId: mulia.id })
  const c = await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training' })

  const res = await staffPlace({ target: { ids: [a.profileId, b.profileId] }, ojtPartnerId: mulia.id, supervisorId: dosen.id })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 2 })
  expect(await placementOf(a.profileId)).toEqual({ ojtPartnerId: mulia.id, supervisorId: dosen.id })
  expect(await placementOf(b.profileId)).toEqual({ ojtPartnerId: mulia.id, supervisorId: dosen.id })
  expect(await placementOf(c.profileId)).toEqual({ ojtPartnerId: null, supervisorId: null })
  const rows = await audits()
  expect(rows).toHaveLength(2)
  const ofB = rows.find((r) => r.entityId === b.profileId)!
  expect(ofB.before).toEqual({ supervisorId: null })
  expect(ofB.after).toEqual({ supervisorId: dosen.id })
})

test('a field left out stays, null clears it, and a filter picks every match', async () => {
  const dosen = await makeDosen()
  const hotelB = await makePartner('Hotel B')
  const cuti = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'cuti', ojtPartnerId: (await makePartner('Hotel A')).id, supervisorId: dosen.id })
  const inHouse = await makeStudent({ nim: '26FBS1002', ...fbs, ojtPartnerId: hotelB.id })

  const res = await staffPlace({ target: { filter: { status: ['cuti'] } }, ojtPartnerId: null })
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await placementOf(cuti.profileId)).toEqual({ ojtPartnerId: null, supervisorId: dosen.id })
  expect(await placementOf(inHouse.profileId)).toEqual({ ojtPartnerId: hotelB.id, supervisorId: null })
})

test('a student in Training keeps a tempat OJT and a pembimbing: neither staff nor the dosen can empty them', async () => {
  const dosen = await makeDosen()
  const hotelA = await makePartner('Hotel A')
  const hotelB = await makePartner('Hotel B')
  const training = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', ojtPartnerId: hotelA.id, supervisorId: dosen.id })
  const inHouse = await makeStudent({ nim: '26FBS1002', ...fbs, ojtPartnerId: hotelA.id })
  const target = { ids: [training.profileId, inHouse.profileId] }
  for (const body of [{ target, ojtPartnerId: null }, { target, supervisorId: null }, { target, ojtPartnerId: hotelB.id, supervisorId: null }]) {
    const res = await staffPlace(body)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatchObject({ code: 'PLACEMENT_REQUIRED', details: { nims: ['26FBS1001'] } })
  }
  // Nobody in the batch changed, not even the In house student
  expect(await placementOf(inHouse.profileId)).toEqual({ ojtPartnerId: hotelA.id, supervisorId: null })
  const own = await call(app, 'POST', '/api/me/supervised-students/bulk-placement', { cookie: await loginAs(app, dosen), json: { ids: [training.profileId], ojtPartnerId: null } })
  expect((await own.json()).error.code).toBe('PLACEMENT_REQUIRED')
  expect(await placementOf(training.profileId)).toEqual({ ojtPartnerId: hotelA.id, supervisorId: dosen.id })
  // Moving to another place is still fine
  expect(await (await staffPlace({ target, ojtPartnerId: hotelB.id })).json()).toEqual({ changed: 2 })
  expect(await audits()).toHaveLength(2)
})

test('the pembimbing must be an active dosen, the tempat OJT a known partner, and the body must change something', async () => {
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training' })
  const notDosen = await makeDosen({ isActive: false })
  const res = await staffPlace({ target: { ids: [a.profileId] }, supervisorId: notDosen.id })
  expect(res.status).toBe(400)
  expect((await res.json()).error.code).toBe('NOT_A_LECTURER')
  const unknown = await staffPlace({ target: { ids: [a.profileId] }, ojtPartnerId: '0b7e5f7e-2f6a-4c2b-9a51-3c1f0f6a9d10' })
  expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, 'PARTNER_NOT_FOUND'])
  // A typed name is no longer a tempat OJT
  expect((await staffPlace({ target: { ids: [a.profileId] }, ojtPartnerId: 'Hotel Mulia' })).status).toBe(422)
  expect((await staffPlace({ target: { ids: [a.profileId] } })).status).toBe(422)
  expect(await audits()).toHaveLength(0)
})

test('starting magang places In house students and makes them Training, in one audited change', async () => {
  const dosen = await makeDosen()
  const hotelA = await makePartner('Hotel A')
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const onLeave = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'cuti' })
  const res = await staffPlace({ target: { ids: [a.profileId, onLeave.profileId] }, ojtPartnerId: hotelA.id, supervisorId: dosen.id, startTraining: true })
  expect(res.status).toBe(200)
  // Only In house students start magang; the one on Cuti is skipped
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await statusOf(a.profileId)).toBe('training')
  expect(await placementOf(a.profileId)).toEqual({ ojtPartnerId: hotelA.id, supervisorId: dosen.id })
  expect(await statusOf(onLeave.profileId)).toBe('cuti')
  expect(await placementOf(onLeave.profileId)).toEqual({ ojtPartnerId: null, supervisorId: null })
  const [row] = await audits()
  // The day magang started goes with the status (today when none is given)
  expect(row.before).toEqual({ status: 'in_house', ojtPartnerId: null, supervisorId: null, statusSince: null })
  expect(row.after).toEqual({ status: 'training', ojtPartnerId: hotelA.id, supervisorId: dosen.id, statusSince: witaDate(new Date()) })
})

test('starting magang needs both a tempat OJT and a pembimbing', async () => {
  const dosen = await makeDosen()
  const a = await makeStudent({ nim: '26FBS1001', ...fbs })
  const ids = [a.profileId]
  const ojtPartnerId = (await makePartner('Hotel A')).id
  expect((await staffPlace({ target: { ids }, ojtPartnerId, startTraining: true })).status).toBe(422)
  expect((await staffPlace({ target: { ids }, ojtPartnerId, supervisorId: null, startTraining: true })).status).toBe(422)
  expect((await staffPlace({ target: { ids }, ojtPartnerId: null, supervisorId: dosen.id, startTraining: true })).status).toBe(422)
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
  const hotelA = await makePartner('Hotel A')
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, name: 'Ayu', status: 'training', supervisorId: me.id, ojtPartnerId: hotelA.id })
  await makeStudent({ nim: '26FBS1002', ...fbs, status: 'in_house', supervisorId: me.id })
  await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', supervisorId: other.id })

  const res = await call(app, 'GET', '/api/me/supervised-students', { cookie: await loginAs(app, me) })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    items: [{ id: mine.profileId, nim: '26FBS1001', name: 'Ayu', jurusan: { code: 'FBS', name: 'F&B Service + Bar & Barista' }, ojtPartner: { id: hotelA.id, name: 'Hotel A' } }],
  })
})

test('a dosen changes only the tempat OJT of their own students in Training', async () => {
  const me = await makeDosen()
  const other = await makeDosen()
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', supervisorId: me.id })
  const mineInHouse = await makeStudent({ nim: '26FBS1002', ...fbs, supervisorId: me.id })
  const theirs = await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', supervisorId: other.id })
  const cookie = await loginAs(app, me)
  const hotelB = await makePartner('Hotel B')

  // supervisorId is not part of the dosen's body, so it is dropped
  const body = { ids: [mine.profileId, mineInHouse.profileId, theirs.profileId], ojtPartnerId: hotelB.id, supervisorId: other.id }
  const res = await call(app, 'POST', '/api/me/supervised-students/bulk-placement', { cookie, json: body })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await placementOf(mine.profileId)).toEqual({ ojtPartnerId: hotelB.id, supervisorId: me.id })
  expect(await placementOf(mineInHouse.profileId)).toEqual({ ojtPartnerId: null, supervisorId: me.id })
  expect(await placementOf(theirs.profileId)).toEqual({ ojtPartnerId: null, supervisorId: other.id })
})

test('only Staf Akademik places students, and only a dosen has supervised students', async () => {
  const a = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training' })
  const dosen = await cookieFor(app, 'dosen')
  const staf = await cookieFor(app)
  const ojtPartnerId = (await makePartner('Hotel A')).id
  expect((await staffPlace({ target: { ids: [a.profileId] }, ojtPartnerId }, dosen)).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/supervised-students', { cookie: staf })).status).toBe(403)
  expect((await call(app, 'POST', '/api/me/supervised-students/bulk-placement', { cookie: staf, json: { ids: [a.profileId], ojtPartnerId } })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/supervised-students', { cookie: await cookieFor(app, 'mahasiswa') })).status).toBe(403)
})

test('starting magang dates the Training status that day', async () => {
  const dosen = await makeDosen()
  const [a, b] = [await makePartner('Hotel A'), await makePartner('Hotel B')]
  const s = await makeStudent({ nim: '26FBS1001', ...fbs, status: 'in_house', statusSince: '2026-02-02' })
  const since = async () => (await db.select({ v: studentProfiles.statusSince }).from(studentProfiles).where(eq(studentProfiles.id, s.profileId)))[0].v
  await staffPlace({ target: { ids: [s.profileId] }, ojtPartnerId: a.id, supervisorId: dosen.id, startTraining: true })
  expect(await statusOf(s.profileId)).toBe('training')
  expect(await since()).toBe(witaDate(new Date()))
  await db.update(studentProfiles).set({ statusSince: '2026-03-03' }).where(eq(studentProfiles.id, s.profileId))
  await staffPlace({ target: { ids: [s.profileId] }, ojtPartnerId: b.id })
  expect(await since()).toBe('2026-03-03')
})
