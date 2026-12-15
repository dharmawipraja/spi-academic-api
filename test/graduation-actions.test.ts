import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent, profileOf, graduateWithNilai } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

// The words and each action's Urungkan are in wisuda-words.test.ts; these are the actions' other edges
const app = createApp()
const OPEN = { registrationClosesOn: '2099-03-31' }
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
let nim = 1000
// A Lulus student written as facts; by default biaya kuliah is lunas (Total bayar 20 juta, nothing left) and the fee isn't ticked
const candidate = async (opts: { roundId: string | null; name?: string; totalFee?: number | null; owes?: number; feePaid?: boolean; outcome?: 'hadir'; tidakIkut?: string }) => {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: opts.name, status: 'lulus', totalFee: opts.totalFee === undefined ? 20_000_000 : opts.totalFee, outstandingBalance: opts.owes ?? 0 })
  return { ...(await makeCandidate({ profileId: s.profileId, roundId: opts.roundId, feePaid: opts.feePaid, outcome: opts.outcome, tidakIkut: opts.tidakIkut })), nim: `24FBS${nim}` }
}
const act = async (json: object, role: 'staf_akademik' | 'pimpinan' = 'staf_akademik') =>
  call(app, 'POST', '/api/graduation-candidates/actions', { cookie: await cookieFor(app, role), json })
const wordOf = async (id: string) => defined((await db.select({ word: wisudaStatus.word }).from(wisudaStatus).where(eq(wisudaStatus.recordId, id)))[0]).word

test('an empty Total bayar is not lunas; a full scholarship is', async () => {
  const round = await makeRound(OPEN)
  const empty = await candidate({ roundId: round.id, name: 'Dewi', totalFee: null })
  const scholarship = await candidate({ roundId: round.id, name: 'Eka', totalFee: 0 })
  expect(await (await act({ action: 'tandai_bayar', ids: [empty.id, scholarship.id] })).json()).toMatchObject({ changed: 2, skipped: [] })
  expect(await wordOf(empty.id)).toBe('belum_lunas')
  expect(await wordOf(scholarship.id)).toBe('terdaftar')
})

test('an unknown id is skipped and named as not found; the rest still change', async () => {
  const round = await makeRound(OPEN)
  const unknown = '00000000-0000-4000-8000-000000000000'
  const c = await candidate({ roundId: round.id })
  expect(await (await act({ action: 'tandai_bayar', ids: [unknown, c.id] })).json()).toEqual({
    changed: 1, changedIds: [c.id], undo: [expect.any(String)],
    skipped: [{ id: unknown, nim: '', name: '', reason: 'TIDAK_DITEMUKAN', message: 'Data wisudanya tidak ditemukan. Muat ulang halaman, lalu coba lagi.' }],
  })
})

test('the fee tick stays through Tidak ikut and Status perkuliahan never changes', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id })
  await act({ action: 'tandai_bayar', ids: [c.id] })
  await act({ action: 'tidak_ikut', ids: [c.id], reason: 'Tidak ada biaya' })
  expect(defined((await db.select().from(wisudaRecords).where(eq(wisudaRecords.id, c.id)))[0]).feePaidAt).not.toBeNull()
  expect(defined(await profileOf(c.studentProfileId)).status).toBe('lulus')
  // Hapus tanda bayar fits any state before Sudah diwisuda (G-8), Tidak ikut too
  expect((await (await act({ action: 'hapus_tanda_bayar', ids: [c.id] })).json()).changed).toBe(1)
  expect(await wordOf(c.id)).toBe('tidak_ikut')
})

test('Ikutkan wisuda lagi waits when the laporan came after the open gelombang\'s Pendaftaran tutup', async () => {
  await makeRound({ registrationClosesOn: '2020-01-31' })
  const s = await makeStudent({ nim: '24FBS9001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  await graduateWithNilai(app, s.profileId)
  const r = firstRow(await db.select().from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, s.profileId)))
  expect(await wordOf(r.id)).toBe('menunggu')
  await act({ action: 'batal', ids: [r.id], reason: 'Salah klik' })
  expect((await (await act({ action: 'ikutkan_wisuda', ids: [r.id] })).json()).changed).toBe(1)
  expect(await wordOf(r.id)).toBe('menunggu')
})

test('Ikutkan gelombang ini and Ikutkan wisuda lagi fit only their own state', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, name: 'Gede' })
  const res = await (await act({ action: 'ikutkan_gelombang', ids: [c.id] })).json()
  expect(res.skipped).toEqual([{ id: c.id, nim: c.nim, name: 'Gede', reason: 'BUKAN_TIDAK_IKUT', message: 'Sudah ikut gelombang ini. Tidak ada yang diubah.' }])
  expect((await (await act({ action: 'ikutkan_wisuda', ids: [c.id] })).json()).skipped).toMatchObject([{ reason: 'BUKAN_BATAL' }])
  await act({ action: 'batal', ids: [c.id], reason: 'Pindah' })
  // A Batal student is out of every gelombang action until Ikutkan wisuda lagi
  for (const action of ['tandai_bayar', 'ikutkan_gelombang']) {
    expect((await (await act({ action, ids: [c.id] })).json()).skipped, action).toEqual([{ id: c.id, nim: c.nim, name: 'Gede', reason: 'BATAL_WISUDA', message: 'Sedang Batal wisuda. Pilih Ikutkan wisuda lagi dulu.' }])
  }
})

test('a tick on a ticked student, or Hapus tanda bayar with no tick, changes nothing and says so', async () => {
  const round = await makeRound(OPEN)
  const paid = await candidate({ roundId: round.id, name: 'Hana', feePaid: true })
  const unpaid = await candidate({ roundId: round.id, name: 'Iwan' })
  expect(await (await act({ action: 'tandai_bayar', ids: [paid.id] })).json()).toEqual({
    changed: 0, changedIds: [], undo: [],
    skipped: [{ id: paid.id, nim: paid.nim, name: 'Hana', reason: 'SUDAH_BAYAR', message: 'Biaya wisudanya sudah ditandai dibayar. Tidak ada yang diubah.' }],
  })
  expect(await (await act({ action: 'hapus_tanda_bayar', ids: [unpaid.id] })).json()).toEqual({
    changed: 0, changedIds: [], undo: [],
    skipped: [{ id: unpaid.id, nim: unpaid.nim, name: 'Iwan', reason: 'BELUM_BAYAR', message: 'Biaya wisudanya belum ditandai dibayar. Tidak ada yang diubah.' }],
  })
  expect([await wordOf(paid.id), await wordOf(unpaid.id)]).toEqual(['terdaftar', 'belum_bayar'])
})

test('only Staf Akademik may act or undo', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id })
  expect((await act({ action: 'tandai_bayar', ids: [c.id] }, 'pimpinan')).status).toBe(403)
  expect((await call(app, 'POST', '/api/graduation-candidates/undo', { cookie: await cookieFor(app, 'pimpinan'), json: { auditIds: ['1'] } })).status).toBe(403)
  expect((await call(app, 'GET', '/api/graduation-candidates/batal', { cookie: await cookieFor(app, 'pimpinan') })).status).toBe(403)
})

test('the bodies are checked: a reason for Tidak ikut and Batal, none for the others, ids once', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id })
  for (const json of [
    { action: 'batal', ids: [c.id] }, { action: 'batal', ids: [c.id], reason: '  ' }, { action: 'tandai_bayar', ids: [c.id], reason: 'X' },
    { action: 'tandai_bayar', ids: [c.id, c.id] }, { action: 'tetapkan_wisuda', ids: [c.id] }, { action: 'tandai_bayar', ids: [] },
  ]) expect((await act(json)).status, JSON.stringify(json)).toBe(422)
  for (const json of [{ auditIds: [] }, { auditIds: ['abc'] }, { auditIds: ['1', '1'] }]) {
    expect((await call(app, 'POST', '/api/graduation-candidates/undo', { cookie: await cookieFor(app), json })).status, JSON.stringify(json)).toBe(422)
  }
})

// A Lulus entry always has a laporan (src/db/invariants.ts); a record written without one stops the actions that join a
// gelombang by the laporan day, with a message, instead of leaving the student out without a word
test('Ikutkan wisuda lagi and opening a gelombang stop with a clear message for a Lulus record that has no laporan', async () => {
  const waiting = await candidate({ roundId: null, name: 'Gita' })
  expect((await (await act({ action: 'batal', ids: [waiting.id], reason: 'Pindah' })).json()).changed).toBe(1)
  const res = await act({ action: 'ikutkan_wisuda', ids: [waiting.id] })
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'LAPORAN_TIDAK_ADA',
    message: `Dokumen akhir Gita (${waiting.nim}) (laporan akhir, atau tugas akhir untuk D3) tidak tercatat, padahal ia Lulus. Urungkan lulus untuk mahasiswa ini, lalu unggah dokumen akhirnya lagi.` })
  expect(await wordOf(waiting.id)).toBe('batal')
  // The same for a waiting student when a gelombang opens: not skipped over
  const other = await candidate({ roundId: null, name: 'Hadi' })
  const opened = await call(app, 'POST', '/api/graduation-rounds', { cookie: await cookieFor(app), json: { name: 'Gelombang 1', registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar' } })
  expect([opened.status, (await opened.json()).error.code]).toEqual([409, 'LAPORAN_TIDAK_ADA'])
  expect(await wordOf(other.id)).toBe('menunggu')
})

// A D3 made Lulus before the tugas akhir rule (lulus_via 'unggah') has no tugas akhir day: its laporan's day decides, so one
// old row never blocks the gelombang for everyone (the nightly check still names it while it waits)
test('a D3 Lulus with no tugas akhir joins by its laporan day: opening a gelombang and Ikutkan wisuda lagi go on', async () => {
  const old = await makeStudent({ nim: '24FBS2001', jurusan: 'FBS', level: 'd3', name: 'Gita' })
  const waiting = await makeCandidate({ profileId: old.profileId, laporanOn: '2026-10-05', via: 'unggah' })
  const batal = await makeStudent({ nim: '24FBS2002', jurusan: 'FBS', level: 'd3' })
  const back = await makeCandidate({ profileId: batal.profileId, laporanOn: '2026-10-05', via: 'unggah', batal: 'Pindah' })
  const opened = await call(app, 'POST', '/api/graduation-rounds', { cookie: await cookieFor(app), json: { name: 'Gelombang 1', registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar' } })
  expect(opened.status).toBe(201)
  expect(await wordOf(waiting.id)).toBe('belum_bayar')
  expect(await (await act({ action: 'ikutkan_wisuda', ids: [back.id] })).json()).toMatchObject({ changed: 1, skipped: [] })
  expect(await wordOf(back.id)).toBe('belum_bayar')
})
