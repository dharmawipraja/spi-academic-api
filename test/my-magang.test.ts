import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor, loginAs, makeDosen, makePartner, makeStudent } from './helpers.ts'

// The Magang card on Beranda (SAK-109, owner 2026-12-13): a student on magang, or back and waiting for the laporan akhir,
// sees where, since when and with which dosen pembimbing, read only, from what staff keep

const app = createApp()
const post = async (path: string, json: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
const mine = async (student: { email: string; password: string }) => {
  const res = await call(app, 'GET', '/api/me/magang', { cookie: await loginAs(app, student) })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}

test('a student on magang sees the tempat, since when and the pembimbing; after Pindah tempat the new one; back, waiting for the laporan (SAK-109)', async () => {
  const s = await makeStudent({ jurusan: 'FBS', level: 'd1', statusSince: '2026-08-01', nim: '26FBS9101' })
  // In house with no magang: no card
  expect(await mine(s)).toEqual({ items: [] })
  const hotel = await makePartner('Hotel Mulia')
  const pak = await makeDosen({ name: 'Pak Made' })
  expect((await (await post('/api/magang/start', { target: { ids: [s.profileId] }, ojtPartnerId: hotel.id, supervisorId: pak.id, since: '2026-09-01' })).json()).changed).toBe(1)
  expect(await mine(s)).toEqual({ items: [{ level: 'd1', state: 'sedang', place: 'Hotel Mulia', placeSince: '2026-09-01', startedOn: '2026-09-01', endedOn: null, supervisor: 'Pak Made' }] })
  const resto = await makePartner('Resto Bali', 'restaurant')
  expect((await (await post('/api/magang/move', { target: { ids: [s.profileId] }, ojtPartnerId: resto.id, on: '2026-10-01' })).json()).changed).toBe(1)
  expect((await mine(s)).items[0]).toMatchObject({ place: 'Resto Bali', placeSince: '2026-10-01', startedOn: '2026-09-01' })
  expect((await (await post('/api/magang/return', { target: { ids: [s.profileId] }, on: '2026-10-20' })).json()).changed).toBe(1)
  expect(await mine(s)).toEqual({ items: [{ level: 'd1', state: 'menunggu_laporan', place: 'Resto Bali', placeSince: '2026-10-01', startedOn: '2026-09-01', endedOn: '2026-10-20', supervisor: 'Pak Made' }] })
})

test('Cuti ends the magang as Berhenti and the card with it; only the signed-in student\'s own magang shows; staff and dosen can\'t call it (SAK-109)', async () => {
  const a = await makeStudent({ jurusan: 'FBS', level: 'd1', statusSince: '2026-08-01', nim: '26FBS9102' })
  const b = await makeStudent({ jurusan: 'FBS', level: 'd1', statusSince: '2026-08-01', nim: '26FBS9103' })
  const placement = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (const s of [a, b]) expect((await (await post('/api/magang/start', { target: { ids: [s.profileId] }, ...placement, since: '2026-09-01' })).json()).changed).toBe(1)
  const cuti = await call(app, 'PATCH', `/api/students/${b.profileId}`, { cookie: await cookieFor(app), json: { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' } })
  expect(cuti.status, await cuti.clone().text()).toBe(200)
  expect((await mine(a)).items).toHaveLength(1)
  expect(await mine(b)).toEqual({ items: [] })
  for (const cookie of [await cookieFor(app), await cookieFor(app, 'dosen'), await cookieFor(app, 'pimpinan')])
    expect((await call(app, 'GET', '/api/me/magang', { cookie })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/magang')).status).toBe(401)
})
