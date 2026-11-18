import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { graduationCandidates, graduationResults } from '../src/modules/graduation/schema.ts'
import { tuitionLunas } from '../src/modules/graduation/status.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent as makeAnyStudent, ownerDb } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'

// The laporan upload and its Urungkan are in laporan.test.ts; these are the wisuda record's own rules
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
  expect(byNim).toEqual({ '24FBS1001': { roundId: round.id, roundName: 'Gelombang 1 · 2027', status: 'belum_bayar', wisudaStatus: 'bisa_wisuda', feePaid: false, ceremonyAt: null, reason: null, skipped: [] }, '24FBS1002': null })
  expect(c.studentProfileId).toBe(a.profileId)
})

test('the Mahasiswa list names the closed rounds a student skipped', async () => {
  const old = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, roundId: null })
  await db.insert(graduationResults).values({ roundId: old.id, studentProfileId: s.profileId, outcome: 'tidak_ikut', reason: 'Sakit' })
  const page = await (await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })).json()
  expect(page.items[0].graduation).toMatchObject({ status: 'menunggu', wisudaStatus: 'bisa_wisuda', skipped: [{ roundName: 'Gelombang 2 · 2026', reason: 'Sakit' }] })
})

test('a Lulus student without a wisuda record can\'t exist: the rule names it and a laporan is not taken for one', async () => {
  await makeRound(OPEN)
  const s = await makeStudent({ nim: '22FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2023-09-01', totalFee: 0 })
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([expect.stringContaining('Lulus without a wisuda record'), 'Lulus whose latest magang has no laporan akhir'])
  const res = await send(await cookieFor(app), s.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NOT_STUDYING')
  expect(await db.select().from(graduationCandidates)).toEqual([])
})

test('the database refuses Wisuda without the wisuda fee ticked', async () => {
  const round = await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const c = await makeCandidate({ profileId: s.profileId, roundId: round.id })
  for (const status of ['wisuda', 'sudah_diwisuda'] as const) {
    await expect(db.update(graduationCandidates).set({ status }).where(eq(graduationCandidates.id, c.id))).rejects.toMatchObject({ cause: { constraint_name: 'graduation_candidates_wisuda_paid' } })
  }
  await db.update(graduationCandidates).set({ status: 'wisuda', feePaidAt: new Date() }).where(eq(graduationCandidates.id, c.id))
  await expect(db.update(graduationCandidates).set({ feePaidAt: null }).where(eq(graduationCandidates.id, c.id))).rejects.toMatchObject({ cause: { constraint_name: 'graduation_candidates_wisuda_paid' } })
})

test('an overpaid student is lunas, one with no total is not', () => {
  expect(tuitionLunas({ totalFee: 1000, outstandingBalance: -500 })).toBe(true)
  expect(tuitionLunas({ totalFee: null, outstandingBalance: null })).toBe(false)
})
