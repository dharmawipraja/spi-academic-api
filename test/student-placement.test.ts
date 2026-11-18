// Tempat magang and dosen pembimbing as the lists and the dosen read them: read from the latest magang (latest_magang). Mulai magang
// and the other magang actions are in magang.test.ts.
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { call, cookieFor, loginAs, makeDosen, makePartner, makeStudent } from './helpers.ts'

const app = createApp()
const fbs = { jurusan: 'FBS', level: 'd1' as const }

test('the student list filters and counts students with no running magang', async () => {
  const dosen = await makeDosen({ name: 'Bu Sari' })
  await makeStudent({ nim: '26FBS1001', ...fbs, status: 'training', ojtPartnerId: (await makePartner()).id, supervisorId: dosen.id })
  const none = await makeStudent({ nim: '26FBS1002', ...fbs })
  const res = await call(app, 'GET', '/api/students?supervisor=none', { cookie: await cookieFor(app) })
  const page = await res.json()
  expect(page.items.map((s: { id: string }) => s.id)).toEqual([none.profileId])
  expect(page.facets.supervisor).toEqual([
    { value: 'none', label: 'Tidak sedang magang', count: 1 },
    { value: dosen.id, label: 'Bu Sari', count: 1 },
  ])
})

test('a dosen lists only their own students in Training, without payment data but with the No HP', async () => {
  const me = await makeDosen()
  const other = await makeDosen()
  const hotelA = await makePartner('Hotel A')
  const mine = await makeStudent({ nim: '26FBS1001', ...fbs, name: 'Ayu', status: 'training', supervisorId: me.id, ojtPartnerId: hotelA.id })
  // A magang under this dosen that ended when the student went Cuti: no longer theirs to follow
  const stopped = await makeStudent({ nim: '26FBS1002', ...fbs, status: 'cuti' })
  await insertMagang(db, { profileId: stopped.profileId, supervisorId: me.id, partnerId: hotelA.id, startedOn: '2026-08-01', endedOn: '2026-09-01', endedAs: 'berhenti' })
  await makeStudent({ nim: '26FBS1003', ...fbs, status: 'training', supervisorId: other.id, ojtPartnerId: hotelA.id })

  const res = await call(app, 'GET', '/api/me/supervised-students', { cookie: await loginAs(app, me) })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    items: [{ id: mine.profileId, nim: '26FBS1001', name: 'Ayu', jurusan: { code: 'FBS', name: 'F&B Service + Bar & Barista' }, ojtPartner: { id: hotelA.id, name: 'Hotel A' }, startedOn: null, placeSince: null, phone: '081234567890' }],
  })
})

test('only a dosen has supervised students', async () => {
  expect((await call(app, 'GET', '/api/me/supervised-students', { cookie: await cookieFor(app) })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/supervised-students', { cookie: await cookieFor(app, 'mahasiswa') })).status).toBe(403)
})
