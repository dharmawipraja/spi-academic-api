import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor, loginAs, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'

const app = createApp()
const OPEN = { registrationClosesOn: '2099-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123-456-7890 a.n. SPI Bali' }
let nim = 1000
const student = async (opts: { owes?: number } = {}) => {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: opts.owes ?? 0, email: `mhs${nim}@mail.test` })
  return { ...s, cookie: await loginAs(app, { email: s.email, password: s.password }) }
}
const mine = async (cookie: string) => {
  const res = await call(app, 'GET', '/api/me/graduation', { cookie })
  expect(res.status).toBe(200)
  return res.json()
}

test('a student sees their checklist, deadline and how to pay', async () => {
  const round = await makeRound(OPEN)
  const s = await student({ owes: 4_500_000 })
  await makeCandidate({ profileId: s.profileId, roundId: round.id })
  expect(await mine(s.cookie)).toEqual({
    status: 'belum_bayar',
    reason: null,
    // The wisuda record here is written straight to the database, with no laporan on a magang
    laporanReceivedOn: null,
    tuition: { totalFee: 20_000_000, outstandingBalance: 4_500_000, lunas: false },
    feePaid: false,
    round: { name: 'Gelombang 1 · 2027', registrationClosesOn: '2099-03-31', paymentInstructions: OPEN.paymentInstructions, ceremonyAt: null, location: null },
  })
  // The laporan stays with staff: no Drive id or link reaches the student
  expect(JSON.stringify(await mine(s.cookie))).not.toMatch(/drive|laporan\.pdf/i)
})

test('the date and location appear once staff fill them in', async () => {
  const round = await makeRound(OPEN)
  const s = await student()
  await makeCandidate({ profileId: s.profileId, roundId: round.id, status: 'wisuda', feePaid: true })
  expect((await mine(s.cookie)).round).toMatchObject({ ceremonyAt: null, location: null })
  await call(app, 'PATCH', `/api/graduation-rounds/${round.id}`, { cookie: await cookieFor(app), json: { ceremonyAt: '2027-06-12T01:00:00.000Z', location: 'Bali Nusa Dua Convention Center' } })
  expect(await mine(s.cookie)).toMatchObject({ status: 'wisuda', feePaid: true, round: { ceremonyAt: '2027-06-12T01:00:00.000Z', location: 'Bali Nusa Dua Convention Center' } })
})

test('a waiting student sees no round; a graduate sees the round they graduated in', async () => {
  const waiting = await student()
  await makeCandidate({ profileId: waiting.profileId, roundId: null, feePaid: true })
  expect(await mine(waiting.cookie)).toMatchObject({ status: 'menunggu', feePaid: true, round: null })

  const closed = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const graduate = await student()
  await makeCandidate({ profileId: graduate.profileId, roundId: closed.id, status: 'sudah_diwisuda', feePaid: true })
  expect(await mine(graduate.cookie)).toMatchObject({ status: 'sudah_diwisuda', round: { name: 'Gelombang 2 · 2026' } })
})

test('without a laporan, or once taken out of wisuda, there is nothing to show', async () => {
  const s = await student()
  expect(await mine(s.cookie)).toBeNull()
  // e.g. a laporan uploaded for the wrong student by mistake
  const removed = await student()
  await makeCandidate({ profileId: removed.profileId, roundId: null, status: 'dikeluarkan', reason: 'Laporan salah orang' })
  expect(await mine(removed.cookie)).toBeNull()
})

test('a student only ever sees their own wisuda', async () => {
  const round = await makeRound(OPEN)
  const a = await student()
  const b = await student()
  await makeCandidate({ profileId: a.profileId, roundId: round.id, feePaid: true })
  await makeCandidate({ profileId: b.profileId, roundId: round.id, status: 'tidak_ikut', reason: 'Tidak ada biaya' })
  expect(await mine(a.cookie)).toMatchObject({ status: 'sudah_bayar', reason: null })
  expect(await mine(b.cookie)).toMatchObject({ status: 'tidak_ikut', reason: 'Tidak ada biaya' })
})
