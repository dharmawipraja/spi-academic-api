import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, lanjutBody, loginAs, makeDosen, makePartner, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'

const app = createApp()
const OPEN = { registrationClosesOn: '2099-03-31', paymentInstructions: 'Rp 1.500.000 ke BCA 123-456-7890 a.n. SPI Bali' }
// Read at each use, not when the file loads, so a run crossing midnight WITA still matches what the API wrote
const today = () => witaDate(new Date())
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
let nim = 1000
const student = async (opts: { owes?: number; training?: boolean } = {}) => {
  const placed = opts.training ? { status: 'training' as const, statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id } : {}
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', totalFee: 20_000_000, outstandingBalance: opts.owes ?? 0, email: `mhs${nim}@mail.test`, ...placed })
  return { ...s, cookie: await loginAs(app, { email: s.email, password: s.password }) }
}
const mine = async (cookie: string) => {
  const res = await call(app, 'GET', '/api/me/graduation', { cookie })
  expect(res.status).toBe(200)
  return res.json()
}
const ROUND = { name: 'Gelombang 1 · 2027', registrationClosesOn: '2099-03-31', paymentInstructions: OPEN.paymentInstructions, ceremonyAt: null, location: null }

test('a student sees their word, what is left of biaya kuliah, the deadline and how to pay', async () => {
  const round = await makeRound(OPEN)
  const s = await student({ owes: 4_500_000 })
  await makeCandidate({ profileId: s.profileId, roundId: round.id })
  expect(await mine(s.cookie)).toEqual({
    status: 'lulus',
    level: 'd1',
    lulusOn: today(),
    // The wisuda record here is written straight to the database, with no laporan on a magang
    laporanReceivedOn: null,
    sisa: 4_500_000,
    lunas: false,
    word: 'belum_bayar',
    reason: null,
    waitingBecause: null,
    lastRoundName: null,
    round: ROUND,
    feePaidOn: null,
  })
  // The laporan stays with staff: no Drive id or link reaches the student
  expect(JSON.stringify(await mine(s.cookie))).not.toMatch(/drive|laporan\.pdf/i)
})

// SAK-42: a Belum bayar card shows biaya kuliah as done only when it is lunas, as the staff screens do. sisa alone can't
// say so: it is null both when nothing is left and when kasir has no Total bayar yet
test('a Belum bayar student sees whether biaya kuliah is lunas', async () => {
  const round = await makeRound(OPEN)
  const paid = await student()
  await makeCandidate({ profileId: paid.profileId, roundId: round.id })
  expect(await mine(paid.cookie)).toMatchObject({ word: 'belum_bayar', sisa: null, lunas: true })
  const owes = await student({ owes: 750_000 })
  await makeCandidate({ profileId: owes.profileId, roundId: round.id })
  expect(await mine(owes.cookie)).toMatchObject({ word: 'belum_bayar', sisa: 750_000, lunas: false })
  const unknown = await makeStudent({ nim: '24FBS4001', jurusan: 'FBS', level: 'd1', totalFee: null, email: 'mhs4001@mail.test' })
  await makeCandidate({ profileId: unknown.profileId, roundId: round.id })
  expect(await mine(await loginAs(app, { email: unknown.email, password: unknown.password }))).toMatchObject({ word: 'belum_bayar', sisa: null, lunas: false })
})

// SAK-111: with no Total bayar at kasir, Staf Akademik's tick Lunas, dikonfirmasi keuangan makes the card say lunas, as the staff screens do
test('a student with no Total bayar at kasir sees biaya kuliah lunas once Staf Akademik ticks it', async () => {
  const round = await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS4002', jurusan: 'FBS', level: 'd1', status: 'lulus', totalFee: null, email: 'mhs4002@mail.test' })
  await makeCandidate({ profileId: s.profileId, roundId: round.id })
  const cookie = await loginAs(app, { email: s.email, password: s.password })
  expect(await mine(cookie)).toMatchObject({ word: 'belum_bayar', sisa: null, lunas: false })
  expect((await call(app, 'PUT', `/api/students/${s.profileId}/lunas-confirmed`, { cookie: await cookieFor(app), json: { confirmed: true } })).status).toBe(200)
  expect(await mine(cookie)).toMatchObject({ word: 'belum_bayar', sisa: null, lunas: true })
})

test('the date and location appear once staff fill them in', async () => {
  const round = await makeRound(OPEN)
  const s = await student()
  await makeCandidate({ profileId: s.profileId, roundId: round.id, feePaid: true })
  expect((await mine(s.cookie)).round).toMatchObject({ ceremonyAt: null, location: null })
  // On or after Pendaftaran tutup (31 Mar 2099)
  expect((await call(app, 'PATCH', `/api/graduation-rounds/${round.id}`, { cookie: await cookieFor(app), json: { ceremonyAt: '2099-06-12T01:00:00.000Z', location: 'Bali Nusa Dua Convention Center' } })).status).toBe(200)
  expect(await mine(s.cookie)).toMatchObject({ word: 'terdaftar', feePaidOn: today(), sisa: null, round: { ceremonyAt: '2099-06-12T01:00:00.000Z', location: 'Bali Nusa Dua Convention Center' } })
})

test('a waiting student sees why; a graduate sees the gelombang they were diwisuda in', async () => {
  const waiting = await student()
  await makeCandidate({ profileId: waiting.profileId, roundId: null, feePaid: true })
  expect(await mine(waiting.cookie)).toMatchObject({ word: 'menunggu', waitingBecause: 'belum_ada_gelombang', feePaidOn: today(), round: null })

  const closed = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const graduate = await student()
  await makeCandidate({ profileId: graduate.profileId, roundId: closed.id, outcome: 'hadir' })
  expect(await mine(graduate.cookie)).toMatchObject({ word: 'sudah_diwisuda', round: { name: 'Gelombang 2 · 2026' } })
  // Tidak hadir names the gelombang they missed, but not as theirs: its Pendaftaran tutup and payment are over
  const away = await student()
  await makeCandidate({ profileId: away.profileId, roundId: closed.id, outcome: 'tidak_hadir', feePaid: true })
  expect(await mine(away.cookie)).toMatchObject({ word: 'menunggu', waitingBecause: 'tidak_hadir', lastRoundName: 'Gelombang 2 · 2026', round: null })
})

test('before any laporan there is nothing; with the laporan in and biaya kuliah not lunas, the card says what is left', async () => {
  const s = await student({ owes: 500_000, training: true })
  expect(await mine(s.cookie)).toBeNull()
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  const waiting = { status: 'in_house', level: 'd1', lulusOn: null, laporanReceivedOn: today(), sisa: 500_000, lunas: false, word: null, reason: null, waitingBecause: null, lastRoundName: null, round: null, feePaidOn: null }
  expect(await mine(s.cookie)).toEqual(waiting)
  // Cuti after the laporan came in: the laporan is still theirs to see, and the card can say it is Cuti that holds Luluskan
  // back; only before any laporan is there nothing
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { status: 'cuti', statusReason: 'Sakit' } })).status).toBe(200)
  expect(await mine(s.cookie)).toEqual({ ...waiting, status: 'cuti' })
  // An entry left for a later program never shows: the new one has no laporan yet
  expect((await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie: await cookieFor(app), json: await lanjutBody({ level: 'd2' }) })).status).toBe(201)
  expect(await mine(s.cookie)).toBeNull()
})

test('a Batal wisuda student is told so, without the reason staff wrote', async () => {
  const s = await student()
  await makeCandidate({ profileId: s.profileId, batal: 'Laporan salah orang' })
  expect(await mine(s.cookie)).toMatchObject({ word: 'batal', reason: null, round: null })
})

test('a student only ever sees their own wisuda', async () => {
  const round = await makeRound(OPEN)
  const a = await student()
  const b = await student()
  await makeCandidate({ profileId: a.profileId, roundId: round.id, feePaid: true })
  await makeCandidate({ profileId: b.profileId, roundId: round.id, tidakIkut: 'Tidak ada biaya' })
  expect(await mine(a.cookie)).toMatchObject({ word: 'terdaftar', reason: null })
  expect(await mine(b.cookie)).toMatchObject({ word: 'tidak_ikut', reason: 'Tidak ada biaya' })
})

test('a Lulus D2 waiting for wisuda keeps its card while D3 is under way (audit 2026-12-09)', async () => {
  const round = await makeRound(OPEN)
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd2', totalFee: 20_000_000, outstandingBalance: 0, email: 'mhs3001@mail.test' })
  const cookie = await loginAs(app, { email: s.email, password: s.password })
  await makeCandidate({ profileId: s.profileId, roundId: round.id, laporanOn: '2026-10-05' })
  const staf = await cookieFor(app)
  // D3 carries the D2 laporan (latest_magang carried) but has no tugas akhir yet
  expect((await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie: staf, json: await lanjutBody({ level: 'd3' }) })).status).toBe(201)
  // A later program counts as lunas, as on the staff screens
  expect(await mine(cookie)).toMatchObject({ status: 'lulus', word: 'belum_bayar', lunas: true, round: { name: ROUND.name, paymentInstructions: OPEN.paymentInstructions } })
})
