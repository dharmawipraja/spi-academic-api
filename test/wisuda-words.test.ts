// The wisuda word (spec 2026-11-18 §6.1 to §6.3): the database keeps facts, and one view (wisuda_status) works out each
// student's word, which every list, filter and the portal read. One test per row of the §6.2 table, then the actions'
// Urungkan, and the screens agreeing.
import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { missingOf, tuitionLunas, wisudaStatus } from '../src/modules/graduation/words.ts'
import { paymentOf } from '../src/modules/students/filter.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { call, cookieFor, lanjutBody, loginAs, makeDosen, makePartner, makeStudent, ownerDb, graduateWithNilai } from './helpers.ts'
import { closeAllHadir, makeCandidate, makeRound } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
// Takes today's laporan, and can be closed: its ceremony has passed
// The ceremony is on or after Pendaftaran tutup (a rule); close() moves both into the past
const OPEN = { registrationClosesOn: '2099-03-31', ceremonyAt: '2099-06-12T01:00:00.000Z' }
const PAST = '2026-01-10T02:00:00.000Z'
const BERUBAH = 'Data sudah berubah sejak itu; muat ulang lalu cek lagi.'
let nim = 1000

// Lulus the way staff make it: a lunas Training student's laporan, uploaded today, both nilai passed, then Luluskan (into the open gelombang, if any)
async function lulus(o: { name?: string } = {}) {
  const s = await makeStudent({
    nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: o.name, email: `m${nim}@mail.test`, status: 'training', statusSince: '2026-02-01',
    ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id, totalFee: 20_000_000, outstandingBalance: 0,
  })
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  const res = await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })
  expect(res.status, await res.clone().text()).toBe(200)
  await graduateWithNilai(app, s.profileId)
  const r = firstRow(await db.select({ id: wisudaRecords.id }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, s.profileId)))
  return { ...s, id: r.id, nim: `24FBS${nim}` }
}
const post = async (path: string, json?: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
const get = async (path: string) => {
  const res = await call(app, 'GET', path, { cookie: await cookieFor(app) })
  expect(res.status, path).toBe(200)
  return res.json()
}
const ok = async (res: Response) => {
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}
const act = (json: object) => post('/api/graduation-candidates/actions', json)
// Opened through the API, so it takes in everyone waiting whose laporan came in by its Pendaftaran tutup
const open = async (name: string, over: object = {}) => {
  const res = await post('/api/graduation-rounds', { name, paymentInstructions: 'Bayar', location: null, registrationClosesOn: OPEN.registrationClosesOn, ceremonyAt: null, ...over })
  expect(res.status, await res.clone().text()).toBe(201)
  return (await res.json()) as { id: string }
}
const moveTutup = async (roundId: string, registrationClosesOn: string) =>
  expect((await call(app, 'PATCH', `/api/graduation-rounds/${roundId}`, { cookie: await cookieFor(app), json: { registrationClosesOn } })).status).toBe(200)
const YESTERDAY = witaDate(new Date(Date.now() - 86_400_000))
const brokenRules = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
const undo = (auditIds: string[]) => post('/api/graduation-candidates/undo', { auditIds })
// Time passes: Pendaftaran tutup and the ceremony go by; then every Terdaftar student is marked Hadir
const close = async (roundId: string) => {
  expect((await call(app, 'PATCH', `/api/graduation-rounds/${roundId}`, { cookie: await cookieFor(app), json: { registrationClosesOn: '2026-01-05', ceremonyAt: PAST } })).status).toBe(200)
  return closeAllHadir(app, await cookieFor(app), roundId)
}
const statusOf = async (profileId: string) => firstRow(await db.select().from(wisudaStatus).where(eq(wisudaStatus.studentProfileId, profileId)), 'wisuda status')
const recordOf = async (id: string) => firstRow(await db.select().from(wisudaRecords).where(eq(wisudaRecords.id, id)), 'wisuda record')
// Kasir's copy of the payment account, as the sync writes it
const owe = (studentId: string, n: number) => db.update(students).set({ paidAmount: 20_000_000 - n }).where(eq(students.id, studentId))

test('in the open gelombang without a tick is belum_bayar', async () => {
  const round = await makeRound(OPEN)
  const s = await lulus()
  expect(await statusOf(s.profileId)).toEqual({
    studentProfileId: s.profileId, recordId: s.id, word: 'belum_bayar', roundId: round.id, feePaidAt: null, lunas: true,
    waitingBecause: null, lastRoundId: null, lastRoundName: null, tidakIkutReason: null,
  })
})

test('ticked but kasir now not lunas is belum_lunas', async () => {
  await makeRound(OPEN)
  const a = await lulus()
  const b = await lulus()
  // The tick records money that came in, even while biaya kuliah isn't lunas (G-6)
  await owe(b.studentId, 500_000)
  expect(await ok(await act({ action: 'tandai_bayar', ids: [a.id, b.id] }))).toEqual({ changed: 2, changedIds: [a.id, b.id], undo: [expect.any(String), expect.any(String)], skipped: [] })
  expect(await statusOf(b.profileId)).toMatchObject({ word: 'belum_lunas', lunas: false })
  // The moment kasir's copy changes, with no action in between (G-3), and back
  expect((await statusOf(a.profileId)).word).toBe('terdaftar')
  await owe(a.studentId, 1_000)
  expect(await statusOf(a.profileId)).toMatchObject({ word: 'belum_lunas', lunas: false })
  await owe(a.studentId, 0)
  expect((await statusOf(a.profileId)).word).toBe('terdaftar')
})

test('ticked and lunas is terdaftar', async () => {
  await makeRound(OPEN)
  const s = await lulus()
  const res = await ok(await act({ action: 'tandai_bayar', ids: [s.id] }))
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'terdaftar', feePaidAt: expect.any(Date), lunas: true })
  // One audit row per student, with the field it changed and the gelombang it applies to
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.id, Number(res.undo[0]))))
  expect([log.action, log.entityType, log.entityId, log.before, log.after]).toEqual([
    'graduation.tandai_bayar', 'wisuda_record', s.id,
    { roundId: (await statusOf(s.profileId)).roundId, feePaidAt: null },
    { roundId: (await statusOf(s.profileId)).roundId, feePaidAt: (await recordOf(s.id)).feePaidAt!.toISOString() },
  ])
})

test('with a Tidak ikut reason is tidak_ikut', async () => {
  const round = await makeRound(OPEN)
  const paid = await lulus({ name: 'Ayu' })
  const unpaid = await lulus({ name: 'Budi' })
  await ok(await act({ action: 'tandai_bayar', ids: [paid.id] }))
  expect((await act({ action: 'tidak_ikut', ids: [paid.id], reason: '   ' })).status).toBe(422)
  expect((await act({ action: 'tidak_ikut', ids: [paid.id] })).status).toBe(422)
  expect(await ok(await act({ action: 'tidak_ikut', ids: [paid.id, unpaid.id], reason: ' Sudah bekerja ' }))).toMatchObject({ changed: 2 })
  // The reason comes before the fee tick and lunas: a ticked, lunas student who won't come is Tidak ikut, not Terdaftar
  expect(await statusOf(paid.profileId)).toMatchObject({ word: 'tidak_ikut', roundId: round.id, feePaidAt: expect.any(Date), tidakIkutReason: 'Sudah bekerja' })
  expect((await statusOf(unpaid.profileId)).word).toBe('tidak_ikut')
  // The tick still records money that came in; the word stays Tidak ikut
  expect(await ok(await act({ action: 'tandai_bayar', ids: [unpaid.id] }))).toMatchObject({ changed: 1, skipped: [] })
  expect(await statusOf(unpaid.profileId)).toMatchObject({ word: 'tidak_ikut', feePaidAt: expect.any(Date) })
  // Every skip names the student and says what to do (G-18): a new reason goes through Ikutkan gelombang ini
  expect(await ok(await act({ action: 'tidak_ikut', ids: [paid.id, unpaid.id], reason: 'Lain' }))).toEqual({
    changed: 0, changedIds: [], undo: [],
    skipped: [
      { id: paid.id, nim: paid.nim, name: 'Ayu', reason: 'SEDANG_TIDAK_IKUT', message: 'Sedang Tidak ikut. Pilih Ikutkan gelombang ini dulu.' },
      { id: unpaid.id, nim: unpaid.nim, name: 'Budi', reason: 'SEDANG_TIDAK_IKUT', message: 'Sedang Tidak ikut. Pilih Ikutkan gelombang ini dulu.' },
    ],
  })
  expect((await statusOf(paid.profileId)).tidakIkutReason).toBe('Sudah bekerja')
})

test('not in the open gelombang is menunggu, with why', async () => {
  // No gelombang has been opened
  const early = await lulus()
  expect(await statusOf(early.profileId)).toMatchObject({ word: 'menunggu', roundId: null, waitingBecause: 'belum_ada_gelombang', lastRoundName: null })
  // Opening one takes every waiting student; this one sits it out, and is waiting again once it closes
  const first = await open('Gelombang 1 · 2026')
  expect((await statusOf(early.profileId)).roundId).toBe(first.id)
  await ok(await act({ action: 'tidak_ikut', ids: [early.id], reason: 'Sakit' }))
  expect((await close(first.id)).status).toBe(200)
  expect(await statusOf(early.profileId)).toMatchObject({ word: 'menunggu', roundId: null, waitingBecause: 'tidak_ikut', lastRoundId: first.id, lastRoundName: 'Gelombang 1 · 2026', tidakIkutReason: 'Sakit' })
  // A carried fee tick shows on a waiting student; a tick can't be added while waiting (G-32), only removed
  await db.update(wisudaRecords).set({ feePaidAt: new Date() }).where(eq(wisudaRecords.id, early.id))
  expect((await statusOf(early.profileId)).feePaidAt).toEqual(expect.any(Date))
  const late = await lulus({ name: 'Citra' })
  expect((await ok(await act({ action: 'tandai_bayar', ids: [late.id] }))).skipped).toEqual([
    { id: late.id, nim: late.nim, name: 'Citra', reason: 'MENUNGGU_GELOMBANG', message: 'Menunggu gelombang wisuda berikutnya. Tandai sudah bayar setelah ia masuk gelombang yang dibuka.' },
  ])
  expect((await ok(await act({ action: 'hapus_tanda_bayar', ids: [early.id] }))).changed).toBe(1)

  // A laporan after the open gelombang's Pendaftaran tutup waits for the next one: opening it took in only those waiting
  // whose laporan came in by then
  await open('Gelombang 2 · 2026', { registrationClosesOn: '2026-01-31' })
  expect((await statusOf(early.profileId)).roundId).toBeNull()
  const tooLate = await lulus()
  expect(await statusOf(tooLate.profileId)).toMatchObject({ word: 'menunggu', roundId: null, waitingBecause: 'lulus_setelah_tutup', lastRoundName: null })
  // Tidak hadir at a closed gelombang (written as facts: attendance closing is the next task's)
  const away = await makeStudent({ nim: '24FBS9001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: away.profileId, roundId: first.id, outcome: 'tidak_hadir' })
  expect(await statusOf(away.profileId)).toMatchObject({ word: 'menunggu', waitingBecause: 'tidak_hadir', lastRoundName: 'Gelombang 1 · 2026', tidakIkutReason: null })
})

test('hadir at a closed gelombang is sudah_diwisuda', async () => {
  const round = await makeRound(OPEN)
  const s = await lulus({ name: 'Dewi' })
  await ok(await act({ action: 'tandai_bayar', ids: [s.id] }))
  expect((await close(round.id)).status).toBe(200)
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'sudah_diwisuda', roundId: null, waitingBecause: null, lastRoundId: round.id, lastRoundName: round.name })
  expect(await db.select({ roundId: wisudaEntries.roundId, outcome: wisudaEntries.outcome }).from(wisudaEntries)).toEqual([{ roundId: round.id, outcome: 'hadir' }])
  // Final: nothing changes it but Koreksi kehadiran
  for (const json of [{ action: 'batal', ids: [s.id], reason: 'X' }, { action: 'hapus_tanda_bayar', ids: [s.id] }]) {
    expect((await ok(await act(json))).skipped).toEqual([{ id: s.id, nim: s.nim, name: 'Dewi', reason: 'SUDAH_DIWISUDA', message: expect.stringMatching(/^Sudah diwisuda/) }])
  }
  expect((await statusOf(s.profileId)).word).toBe('sudah_diwisuda')
})

test('batal is batal', async () => {
  const first = await makeRound(OPEN)
  const s = await lulus()
  await ok(await act({ action: 'tidak_ikut', ids: [s.id], reason: 'Sakit' }))
  const res = await ok(await act({ action: 'batal', ids: [s.id], reason: ' Tidak akan ikut ' }))
  expect(res).toEqual({ changed: 1, changedIds: [s.id], undo: [expect.any(String)], skipped: [] })
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'batal', roundId: null, waitingBecause: null, tidakIkutReason: null })
  expect(await recordOf(s.id)).toMatchObject({ batalReason: 'Tidak akan ikut', batalAt: expect.any(Date) })
  expect(await db.select().from(wisudaEntries)).toEqual([])
  // Never joins a gelombang: not the next one opened either
  expect((await close(first.id)).status).toBe(200)
  const next = await open('Gelombang 2 · 2027')
  expect((await statusOf(s.profileId)).word).toBe('batal')
  // Ikutkan wisuda lagi joins like a fresh Lulus: the laporan day decides, and today is before Pendaftaran tutup
  await ok(await act({ action: 'ikutkan_wisuda', ids: [s.id] }))
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'belum_bayar', roundId: next.id })
  expect(await recordOf(s.id)).toMatchObject({ batalReason: null, batalAt: null })
})

test('missingOf lists the fee first, then the sisa', () => {
  expect(missingOf({ feePaidAt: null, lunas: false, sisa: 1_000_000 })).toEqual(['Biaya wisuda', 'Biaya kuliah · sisa Rp 1.000.000'])
  expect(missingOf({ feePaidAt: new Date(), lunas: false, sisa: null })).toEqual(['Biaya kuliah · Total bayar belum diisi'])
  expect(missingOf({ feePaidAt: null, lunas: true, sisa: null })).toEqual(['Biaya wisuda'])
  expect(missingOf({ feePaidAt: new Date(), lunas: true, sisa: null })).toEqual([])
})

test('the view\'s lunas is tuitionLunas, including a program the student went on from', async () => {
  const cases: { totalFee: number | null; outstandingBalance: number }[] = [
    { totalFee: null, outstandingBalance: 0 }, { totalFee: 1_000, outstandingBalance: -500 }, { totalFee: 1_000, outstandingBalance: 500 }, { totalFee: 0, outstandingBalance: 0 },
  ]
  for (const c of cases) {
    const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', ...c })
    await makeCandidate({ profileId: s.profileId })
    const row = firstRow(await db.select({ totalFee: students.totalFee, outstandingBalance: students.outstandingBalance }).from(students).where(eq(students.id, s.studentId)))
    expect((await statusOf(s.profileId)).lunas, JSON.stringify(c)).toBe(tuitionLunas(row))
  }
  // Owing for D2 doesn't hold back the finished D1 (Review Focus 4)
  const d1 = await makeStudent({ nim: '24FBS9002', jurusan: 'FBS', level: 'd1', totalFee: 1_000, outstandingBalance: 500 })
  await makeCandidate({ profileId: d1.profileId })
  expect((await post(`/api/students/${d1.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  expect((await statusOf(d1.profileId)).lunas).toBe(tuitionLunas({ totalFee: 1_000, outstandingBalance: 500, hasLaterProgram: true }))
  expect((await statusOf(d1.profileId)).lunas).toBe(true)
})

// Three places say "lunas": tuitionLunas (the portal and Luluskan), the view's lunas (the word) and paymentOf (the Pembayaran filter)
test('tuitionLunas, the view\'s lunas and paymentOf agree; a later program is lunas for the entry, while the account stays as kasir has it', async () => {
  const cases: [string, { totalFee: number | null; outstandingBalance: number; ticked?: boolean }, boolean, string][] = [
    ['lunas', { totalFee: 1_000, outstandingBalance: 0 }, true, 'lunas'],
    ['kelebihan bayar', { totalFee: 1_000, outstandingBalance: -500 }, true, 'lunas'],
    ['belum lunas', { totalFee: 1_000, outstandingBalance: 500 }, false, 'belum'],
    ['belum diisi', { totalFee: null, outstandingBalance: 0 }, false, 'belum_diisi'],
    // SAK-111: with no Total bayar, the entry's tick Lunas, dikonfirmasi keuangan; with one, kasir decides
    ['belum diisi, dicentang', { totalFee: null, outstandingBalance: 0, ticked: true }, true, 'lunas'],
    ['belum lunas, dicentang', { totalFee: 1_000, outstandingBalance: 500, ticked: true }, false, 'belum'],
  ]
  for (const [label, { ticked, ...c }, lunas, payment] of cases) {
    const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', ...c })
    await makeCandidate({ profileId: s.profileId })
    if (ticked) await db.update(studentProfiles).set({ lunasConfirmedAt: new Date(), lunasConfirmedBy: s.userId }).where(eq(studentProfiles.id, s.profileId))
    // paymentOf reads the entry's tick, so it is read from the entry, as the list and its filter do
    const row = firstRow(await db.select({ totalFee: students.totalFee, outstandingBalance: students.outstandingBalance, lunasConfirmedAt: studentProfiles.lunasConfirmedAt, payment: paymentOf })
      .from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(studentProfiles.id, s.profileId)))
    expect([tuitionLunas(row), (await statusOf(s.profileId)).lunas, row.payment === 'lunas'], label).toEqual([lunas, lunas, lunas])
    expect(row.payment, label).toBe(payment)
  }
  const d1 = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', totalFee: 1_000, outstandingBalance: 500 })
  await makeCandidate({ profileId: d1.profileId })
  expect((await post(`/api/students/${d1.profileId}/continue`, await lanjutBody({ level: 'd2', jurusan: 'FBS', intakeYear: 2027 }))).status).toBe(201)
  const acct = firstRow(await db.select({ totalFee: students.totalFee, outstandingBalance: students.outstandingBalance, payment: paymentOf })
    .from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(studentProfiles.id, d1.profileId)))
  expect([tuitionLunas({ ...acct, hasLaterProgram: true }), (await statusOf(d1.profileId)).lunas, acct.payment]).toEqual([true, true, 'belum'])
})

test('Urungkan of Hapus tanda bayar restores the same date', async () => {
  const round = await makeRound(OPEN)
  const s = await lulus({ name: 'Eka' })
  await ok(await act({ action: 'tandai_bayar', ids: [s.id] }))
  const ticked = (await recordOf(s.id)).feePaidAt!
  const removed = await ok(await act({ action: 'hapus_tanda_bayar', ids: [s.id] }))
  expect(removed).toEqual({ changed: 1, changedIds: [s.id], undo: [expect.any(String)], skipped: [] })
  expect((await recordOf(s.id)).feePaidAt).toBeNull()
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.id, Number(removed.undo[0]))))
  expect([log.action, log.before, log.after]).toEqual(['graduation.hapus_tanda_bayar', { roundId: round.id, feePaidAt: ticked.toISOString() }, { roundId: round.id, feePaidAt: null }])

  expect(await ok(await undo(removed.undo))).toEqual({ changed: 1, changedIds: [s.id], undo: [], skipped: [] })
  expect((await recordOf(s.id)).feePaidAt!.getTime()).toBe(ticked.getTime())
  expect((await statusOf(s.profileId)).word).toBe('terdaftar')
  const undone = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.urungkan')))
  expect([undone.entityId, undone.before, undone.after]).toEqual([s.id, { roundId: round.id, feePaidAt: null }, { roundId: round.id, feePaidAt: ticked.toISOString(), undoes: removed.undo[0] }])

  // Again: the row no longer equals what the step left, so nothing is restored
  const again = await ok(await undo(removed.undo))
  expect(again).toEqual({ changed: 0, changedIds: [], undo: [], skipped: [{ id: s.id, nim: s.nim, name: 'Eka', reason: 'LANGKAH_BERUBAH', message: BERUBAH }] })
  // Only a wisuda action's own row is undone: an id that names no wisuda step (the Lulus row, an unknown id) names no
  // student either, so the whole request is refused and nothing changes
  const lulusRow = firstRow(await db.select({ id: auditLogs.id }).from(auditLogs).where(eq(auditLogs.action, 'student.lulus')))
  for (const ids of [[String(lulusRow.id)], ['999999', removed.undo[0]]]) {
    const res = await undo(ids)
    expect([res.status, (await res.json()).error.code]).toEqual([404, 'LANGKAH_TIDAK_DITEMUKAN'])
  }
  expect((await recordOf(s.id)).feePaidAt!.getTime()).toBe(ticked.getTime())
})

test('Urungkan of two steps on one student counts the student once, and a skip names the record', async () => {
  await makeRound(OPEN)
  const s = await lulus({ name: 'Eka' })
  const t = await lulus({ name: 'Fajar' })
  const paid = await ok(await act({ action: 'tandai_bayar', ids: [s.id, t.id] }))
  const away = await ok(await act({ action: 'tidak_ikut', ids: [s.id], reason: 'Sakit' }))
  // Fajar's tick is removed by hand meanwhile, so his Urungkan finds the row changed
  await ok(await act({ action: 'hapus_tanda_bayar', ids: [t.id] }))
  const out = await ok(await undo([...paid.undo, ...away.undo]))
  expect(out).toEqual({
    changed: 1, changedIds: [s.id], undo: [],
    skipped: [{ id: t.id, nim: t.nim, name: 'Fajar', reason: 'LANGKAH_BERUBAH', message: BERUBAH }],
  })
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'belum_bayar', feePaidAt: null })
})

test('Urungkan of Tidak ikut keeps nothing stale and Ikutkan gelombang ini is its inverse', async () => {
  const round = await makeRound(OPEN)
  const s = await lulus()
  const entry = async () => db.select().from(wisudaEntries).where(eq(wisudaEntries.studentProfileId, s.profileId))
  const start = await entry()
  const out = await ok(await act({ action: 'tidak_ikut', ids: [s.id], reason: 'Sakit' }))
  expect(await entry()).toEqual([{ ...start[0], tidakIkutReason: 'Sakit' }])
  expect(await ok(await undo(out.undo))).toMatchObject({ changed: 1 })
  expect(await entry()).toEqual(start)
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'belum_bayar', tidakIkutReason: null })

  await ok(await act({ action: 'tidak_ikut', ids: [s.id], reason: 'Kerja' }))
  const back = await ok(await act({ action: 'ikutkan_gelombang', ids: [s.id] }))
  expect(back).toMatchObject({ changed: 1, changedIds: [s.id] })
  expect(await entry()).toEqual(start)
  // The reason it took away stays in its audit row
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.id, Number(back.undo[0]))))
  expect([log.action, log.before, log.after]).toEqual(['graduation.ikutkan_gelombang', { roundId: round.id, tidakIkutReason: 'Kerja' }, { roundId: round.id, tidakIkutReason: null }])
  // And its own Urungkan puts the reason back
  await ok(await undo(back.undo))
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'tidak_ikut', tidakIkutReason: 'Kerja' })
})

test('Urungkan of Batal wisuda puts the student back in the gelombang, unless it has closed', async () => {
  const round = await makeRound(OPEN)
  const s = await lulus()
  await ok(await act({ action: 'tidak_ikut', ids: [s.id], reason: 'Sakit' }))
  // The entry comes back as it was (its row is new, so only its created_at differs)
  const entries = () => db.select({ roundId: wisudaEntries.roundId, joinedAt: wisudaEntries.joinedAt, tidakIkutReason: wisudaEntries.tidakIkutReason, outcome: wisudaEntries.outcome }).from(wisudaEntries)
  const before = await entries()
  const out = await ok(await act({ action: 'batal', ids: [s.id], reason: 'Salah klik' }))
  expect(await ok(await undo(out.undo))).toMatchObject({ changed: 1 })
  expect(await entries()).toEqual(before)
  expect(before).toEqual([{ roundId: round.id, joinedAt: expect.any(Date), tidakIkutReason: 'Sakit', outcome: null }])
  expect(await recordOf(s.id)).toMatchObject({ batalReason: null, batalAt: null })
  // Once the gelombang has closed, there is no going back into it
  const again = await ok(await act({ action: 'batal', ids: [s.id], reason: 'Tidak akan ikut' }))
  expect((await close(round.id)).status).toBe(200)
  expect((await ok(await undo(again.undo))).skipped).toMatchObject([{ id: s.id, reason: 'LANGKAH_BERUBAH', message: BERUBAH }])
  expect((await statusOf(s.profileId)).word).toBe('batal')
})

test('Urungkan of Batal wisuda for a waiting student joins the gelombang that passed them over meanwhile', async () => {
  // Waiting with no gelombang open, then Batal; a gelombang opens, which doesn't take a Batal student; then Urungkan
  const s = await lulus()
  const out = await ok(await act({ action: 'batal', ids: [s.id], reason: 'Salah klik' }))
  const g = await open('Gelombang 1 · 2027')
  expect((await statusOf(s.profileId)).word).toBe('batal')
  expect(await ok(await undo(out.undo))).toEqual({ changed: 1, changedIds: [s.id], undo: [], skipped: [] })
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'belum_bayar', roundId: g.id })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.urungkan')))
  expect(log.after).toEqual({ roundId: g.id, batalReason: null, batalAt: null, joinedAt: expect.any(String), undoes: out.undo[0] })

  // Waiting because the laporan came after Pendaftaran tutup, then Batal; Pendaftaran tutup moves past the laporan day
  // (taking in those waiting, not a Batal student); then Urungkan
  await moveTutup(g.id, YESTERDAY)
  const late = await lulus()
  expect((await statusOf(late.profileId)).waitingBecause).toBe('lulus_setelah_tutup')
  const again = await ok(await act({ action: 'batal', ids: [late.id], reason: 'Salah klik' }))
  await moveTutup(g.id, '2099-03-31')
  expect((await statusOf(late.profileId)).word).toBe('batal')
  await ok(await undo(again.undo))
  expect(await statusOf(late.profileId)).toMatchObject({ word: 'belum_bayar', roundId: g.id })
  expect(await brokenRules()).toEqual([])
})

test('a second Batal wisuda changes nothing', async () => {
  await makeRound(OPEN)
  const s = await lulus({ name: 'Fajar' })
  await ok(await act({ action: 'batal', ids: [s.id], reason: 'Pertama' }))
  const first = await recordOf(s.id)
  expect(await ok(await act({ action: 'batal', ids: [s.id], reason: 'Kedua' }))).toEqual({
    changed: 0, changedIds: [], undo: [],
    skipped: [{ id: s.id, nim: s.nim, name: 'Fajar', reason: 'SUDAH_BATAL', message: 'Sudah Batal wisuda. Tidak ada yang diubah.' }],
  })
  expect(await recordOf(s.id)).toEqual(first)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.batal'))).toHaveLength(1)
})

test('the Mahasiswa filter, the gelombang list and the portal give the same word for the same student', async () => {
  // Gelombang 1 has closed with one student there; Gelombang 2 opens with the rest, and once its Pendaftaran tutup is
  // past, one more Lulus waits for the next
  const g1 = await makeRound({ ...OPEN, name: 'Gelombang 1 · 2026' })
  const diwisuda = await lulus()
  await ok(await act({ action: 'tandai_bayar', ids: [diwisuda.id] }))
  expect((await close(g1.id)).status).toBe(200)
  const g2 = await open('Gelombang 1 · 2027')
  const belumBayar = await lulus()
  const belumLunas = await lulus()
  const terdaftar = await lulus()
  const tidakIkut = await lulus()
  const batal = await lulus()
  await ok(await act({ action: 'tandai_bayar', ids: [belumLunas.id, terdaftar.id] }))
  await owe(belumLunas.studentId, 500_000)
  await ok(await act({ action: 'tidak_ikut', ids: [tidakIkut.id], reason: 'Kerja' }))
  await ok(await act({ action: 'batal', ids: [batal.id], reason: 'Pindah ke luar negeri' }))
  await moveTutup(g2.id, YESTERDAY)
  const menunggu = await lulus()
  expect(await brokenRules()).toEqual([])
  const want = new Map([
    [belumBayar, 'belum_bayar'], [belumLunas, 'belum_lunas'], [terdaftar, 'terdaftar'], [tidakIkut, 'tidak_ikut'],
    [menunggu, 'menunggu'], [diwisuda, 'sudah_diwisuda'], [batal, 'batal'],
  ].map(([s, word]) => [(s as { profileId: string }).profileId, word as string]))

  // The Mahasiswa page: each word's filter, and the word on the row
  const mahasiswa = new Map<string, string>()
  for (const word of new Set(want.values())) {
    const page = await get(`/api/students?wisuda=${word}`)
    for (const item of page.items as { id: string; graduation: { word: string } }[]) {
      expect(item.graduation.word).toBe(word)
      mahasiswa.set(item.id, word)
    }
  }
  expect(mahasiswa).toEqual(want)

  // The Wisuda page's lists
  type Item = { id: string; studentProfileId: string; word: string; missing: string[] }
  const lists = [`/api/graduation-rounds/${g2.id}/candidates`, `/api/graduation-rounds/${g1.id}/candidates`, '/api/graduation-candidates/waiting', '/api/graduation-candidates/batal']
  const wisuda = new Map<string, string>()
  for (const path of lists) for (const c of (await get(path)) as Item[]) wisuda.set(c.studentProfileId, c.word)
  expect(wisuda).toEqual(want)
  const inG2 = (await get(defined(lists[0]))) as Item[]
  expect(Object.fromEntries(inG2.map((c) => [c.word, c.missing]))).toEqual({
    belum_bayar: ['Biaya wisuda'], belum_lunas: ['Biaya kuliah · sisa Rp 500.000'], terdaftar: [], tidak_ikut: ['Biaya wisuda'],
  })

  // The portal, as each student
  const portal = new Map<string, string>()
  for (const s of [belumBayar, belumLunas, terdaftar, tidakIkut, menunggu, diwisuda, batal]) {
    const res = await call(app, 'GET', '/api/me/graduation', { cookie: await loginAs(app, { email: s.email, password: s.password }) })
    portal.set(s.profileId, (await res.json()).word)
  }
  expect(portal).toEqual(want)

  // The student page knows which Urungkan fits a Lulus, from the step that made it
  // recordId is what the wisuda actions take (the Candidate id), so the student page can act on its own wisuda record
  const terdaftarId = inG2.find((c) => c.studentProfileId === terdaftar.profileId)?.id
  expect(terdaftarId).toBeTruthy()
  expect((await get(`/api/students/${terdaftar.profileId}`)).graduation).toEqual({ recordId: terdaftarId, word: 'terdaftar', roundName: 'Gelombang 1 · 2027', lastRoundName: null, reason: null, batalReason: null, waitingBecause: null, feePaid: true, lulusVia: 'luluskan' })
  expect((await get(`/api/students/${diwisuda.profileId}`)).graduation).toMatchObject({ word: 'sudah_diwisuda', roundName: 'Gelombang 1 · 2026' })
  expect((await get(`/api/students/${menunggu.profileId}`)).graduation).toMatchObject({ word: 'menunggu', roundName: null, waitingBecause: 'lulus_setelah_tutup' })
  // Eight uploads, seven student logins and some thirty staff requests, each signing a staff user in (argon2)
}, 30_000)

// A student some step changed is never also a skip
test('Urungkan of two steps on one student, the older one stale by then, counts the student as changed and not as a skip', async () => {
  await makeRound(OPEN)
  const s = await lulus({ name: 'Gita' })
  const first = await ok(await act({ action: 'tandai_bayar', ids: [s.id] }))
  await ok(await act({ action: 'hapus_tanda_bayar', ids: [s.id] }))
  const third = await ok(await act({ action: 'tandai_bayar', ids: [s.id] }))
  // The newest step goes back; the older tick is not the one in the row now, so it would have been stale
  const out = await ok(await undo([...first.undo, ...third.undo]))
  expect(out).toEqual({ changed: 1, changedIds: [s.id], undo: [], skipped: [] })
  expect(await statusOf(s.profileId)).toMatchObject({ word: 'belum_bayar', feePaidAt: null })
})

test('Urungkan of a step on a student whose Lulus was undone since skips it with a message that explains why', async () => {
  await makeRound(OPEN)
  const s = await lulus({ name: 'Hadi' })
  const paid = await ok(await act({ action: 'tandai_bayar', ids: [s.id] }))
  await ok(await act({ action: 'hapus_tanda_bayar', ids: [s.id] }))
  // Urungkan lulus takes the wisuda record with it
  expect((await ok(await post('/api/magang/lulus/undo', { ids: [s.profileId] }))).changed).toBe(1)
  const out = await ok(await undo(paid.undo))
  expect(out).toEqual({ changed: 0, changedIds: [], undo: [], skipped: [{ id: s.id, nim: '', name: '', reason: 'LANGKAH_BERUBAH',
    message: 'Data wisudanya sudah dihapus (Urungkan lulus atau Urungkan unggah laporan), jadi langkah ini tidak diurungkan. Tidak ada yang diubah.' }] })
})
