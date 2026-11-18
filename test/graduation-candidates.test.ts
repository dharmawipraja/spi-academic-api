import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { tuitionLunas } from '../src/modules/graduation/words.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent as makeAnyStudent, ownerDb } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'

// The laporan upload and its Urungkan are in laporan.test.ts, the words in wisuda-words.test.ts; these are the wisuda
// record's own rules
const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const OPEN = { registrationClosesOn: '2099-03-31' }
const send = (cookie: string, studentProfileId: string) => {
  const body = new FormData()
  body.set('studentProfileId', studentProfileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  return Promise.resolve(app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body }))
}
const makeStudent = async (o: Parameters<typeof makeAnyStudent>[0]) => makeAnyStudent({ status: 'training', ...(await placement()), ...o })
const placement = async () => ({ ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })

test('the Mahasiswa list shows where each student is in wisuda', async () => {
  const round = await makeRound(OPEN)
  const a = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  const c = await makeCandidate({ profileId: a.profileId, roundId: round.id })
  const page = await (await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })).json()
  const byNim = Object.fromEntries(page.items.map((s: { nim: string; graduation: unknown }) => [s.nim, s.graduation]))
  expect(byNim).toEqual({ '24FBS1001': { recordId: expect.any(String), word: 'belum_bayar', roundName: 'Gelombang 1 · 2027', lastRoundName: null, reason: null, batalReason: null, waitingBecause: null, feePaid: false, lulusVia: 'luluskan' }, '24FBS1002': null })
  expect(c.studentProfileId).toBe(a.profileId)
})

test('the Mahasiswa list names the closed gelombang a student sat out and why they wait', async () => {
  const old = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, roundId: old.id, outcome: 'tidak_ikut', tidakIkut: 'Sakit' })
  const page = await (await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })).json()
  expect(page.items[0].graduation).toEqual({ recordId: expect.any(String), word: 'menunggu', roundName: 'Gelombang 2 · 2026', lastRoundName: 'Gelombang 2 · 2026', reason: 'Sakit', batalReason: null, waitingBecause: 'tidak_ikut', feePaid: false, lulusVia: 'luluskan' })
})

test('the student page names the reason for Tidak ikut, and staff (not the portal) see the Batal reason', async () => {
  const b = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: b.profileId, batal: 'Laporan salah orang' })
  const page = await (await call(app, 'GET', `/api/students/${b.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(page.graduation).toMatchObject({ word: 'batal', reason: null, batalReason: 'Laporan salah orang' })
})

test('a Lulus student without a wisuda record can\'t exist: the rule names it and a laporan is not taken for one', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '22FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2023-09-01', totalFee: 0 })
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([expect.stringContaining('Lulus without a wisuda record'), 'Lulus whose latest magang has no laporan akhir'])
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NOT_STUDYING')
  expect(await db.select().from(wisudaRecords)).toEqual([])
})

test('the database keeps Batal wisuda whole, a Tidak ikut outcome with its reason, and an entry only with a record', async () => {
  const round = await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const r = await makeCandidate({ profileId: s.profileId })
  for (const set of [{ batalReason: 'X' }, { batalAt: new Date() }]) {
    await expect(db.update(wisudaRecords).set(set).where(eq(wisudaRecords.id, r.id))).rejects.toMatchObject({ cause: { constraint_name: 'wisuda_records_batal_whole' } })
  }
  await expect(db.insert(wisudaEntries).values({ roundId: round.id, studentProfileId: s.profileId, joinedAt: new Date(), outcome: 'tidak_ikut' }))
    .rejects.toMatchObject({ cause: { constraint_name: 'wisuda_entries_tidak_ikut_reason' } })
  const other = await makeAnyStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1' })
  await expect(db.insert(wisudaEntries).values({ roundId: round.id, studentProfileId: other.profileId, joinedAt: new Date() }))
    .rejects.toMatchObject({ cause: { constraint_name: 'wisuda_entries_record_fk' } })
})

test('an overpaid student is lunas, one with no total is not', () => {
  expect(tuitionLunas({ totalFee: 1000, outstandingBalance: -500 })).toBe(true)
  expect(tuitionLunas({ totalFee: null, outstandingBalance: null })).toBe(false)
})
