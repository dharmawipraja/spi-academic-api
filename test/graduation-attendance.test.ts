// Tutup gelombang = attendance: the gelombang's phase, Hapus gelombang, the attendance
// sheet, closing with who came, Koreksi kehadiran, and the Excel downloads.
import { expect, test } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import ExcelJS from 'exceljs'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { checkData } from '../src/db/invariants.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { listRounds } from '../src/modules/graduation/rounds.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import type { AlumniStatus } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent, ownerDb, readXlsx, graduateWithNilai } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const PAST = '2026-01-10T02:00:00.000Z'
const FUTURE = '2099-06-12T01:00:00.000Z'
// The ceremony has passed: Pendaftaran tutup before it
const PASSED = { registrationClosesOn: '2026-01-05', ceremonyAt: PAST }
const PASSED_DATES = { registrationClosesOn: PASSED.registrationClosesOn, ceremonyAt: new Date(PAST) }
const DAY = 86_400_000
let nim = 3000

const post = async (path: string, json?: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
const get = async (path: string) => {
  const res = await call(app, 'GET', path, { cookie: await cookieFor(app) })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}
const sheetOf = (roundId: string) => get(`/api/graduation-rounds/${roundId}/attendance`)
const close = (roundId: string, hadir: string[]) => post(`/api/graduation-rounds/${roundId}/close`, { hadir })
const fix = (roundId: string, json: { id: string; hadir: boolean; reason: string }) => post(`/api/graduation-rounds/${roundId}/attendance-fix`, json)
const brokenRules = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
const statusOf = async (recordId: string) => firstRow(await db.select().from(wisudaStatus).where(eq(wisudaStatus.recordId, recordId)), 'wisuda status')
const entryOf = async (roundId: string, profileId: string) =>
  (await db.select().from(wisudaEntries).where(and(eq(wisudaEntries.roundId, roundId), eq(wisudaEntries.studentProfileId, profileId))))[0]
const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string; message: string; details?: unknown } }).error

// A Lulus student written as facts: in `roundId` (Belum bayar unless feePaid; Tidak ikut with tidakIkut), owing `owes` of
// biaya kuliah, Batal with `batal`, with a Status alumni with `alumni`
async function student(roundId: string | null, o: { name: string; feePaid?: boolean; tidakIkut?: string; owes?: number; batal?: string; alumni?: AlumniStatus }) {
  const s = await makeStudent({
    nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: o.name, totalFee: 20_000_000, outstandingBalance: o.owes ?? 0,
    ...(o.alumni && { status: 'lulus' as const, alumniStatus: o.alumni, alumniSince: '2026-02-01' }),
  })
  const record = await makeCandidate({ profileId: s.profileId, roundId, feePaid: o.feePaid, tidakIkut: o.tidakIkut, batal: o.batal, laporanOn: '2026-03-01' })
  return { ...s, id: record.id, nim: `24FBS${nim}` }
}
// When the fee was ticked and the student joined
const at = async (s: { id: string; profileId: string }, roundId: string, m: { feePaidAt: string; joinedAt: string }) => {
  await db.update(wisudaRecords).set({ feePaidAt: new Date(m.feePaidAt) }).where(eq(wisudaRecords.id, s.id))
  await db.update(wisudaEntries).set({ joinedAt: new Date(m.joinedAt) }).where(and(eq(wisudaEntries.roundId, roundId), eq(wisudaEntries.studentProfileId, s.profileId)))
}

// Lulus the way staff make it: a lunas Training student's laporan, uploaded today, both nilai passed, then Luluskan, into the open gelombang if any
async function lulus(name: string) {
  const s = await makeStudent({
    nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name, status: 'training', statusSince: '2026-02-01',
    ojtPartnerId: (await makePartner(`Hotel ${nim}`)).id, supervisorId: (await makeDosen()).id, totalFee: 20_000_000, outstandingBalance: 0,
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
// Time passes: Pendaftaran tutup two days ago, the ceremony yesterday
const pass = (roundId: string) => db.update(graduationRounds)
  .set({ registrationClosesOn: witaDate(new Date(Date.now() - 2 * DAY)), ceremonyAt: new Date(Date.now() - DAY) }).where(eq(graduationRounds.id, roundId))

test('Terdaftar before the ceremony are pre-ticked; ticked or joined after it are not', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-04-05', ceremonyAt: '2026-04-20T01:00:00.000Z' })
  const before = '2026-04-10T02:00:00.000Z'
  const after = '2026-04-21T02:00:00.000Z'
  await at(await student(round.id, { name: 'Ayu', feePaid: true }), round.id, { feePaidAt: before, joinedAt: before })
  await at(await student(round.id, { name: 'Budi', feePaid: true }), round.id, { feePaidAt: after, joinedAt: before })
  await at(await student(round.id, { name: 'Citra', feePaid: true }), round.id, { feePaidAt: before, joinedAt: after })
  await student(round.id, { name: 'Dewi' })
  await student(round.id, { name: 'Eka', feePaid: true, owes: 500_000 })
  await student(round.id, { name: 'Fajar', tidakIkut: 'Sakit' })
  const sheet = await sheetOf(round.id)
  expect(sheet.rows.map((r: Record<string, unknown>) => [r.name, r.word, r.preTicked, r.canAttend, r.note, r.reason, r.sisa])).toEqual([
    ['Ayu', 'terdaftar', true, true, null, null, null],
    ['Budi', 'terdaftar', false, true, 'bayar_setelah_upacara', null, null],
    ['Citra', 'terdaftar', false, true, 'gabung_setelah_upacara', null, null],
    // What closing will record for those who can't be Hadir
    ['Dewi', 'belum_bayar', false, false, 'belum_bayar', 'belum bayar biaya wisuda', null],
    ['Eka', 'belum_lunas', false, false, 'belum_lunas', 'biaya kuliah belum lunas', 500_000],
    ['Fajar', 'tidak_ikut', false, false, 'tidak_ikut', 'Sakit', null],
  ])
  expect(sheet.rows[0]).toMatchObject({ id: expect.any(String), nim: expect.stringMatching(/^24FBS/) })
  expect(sheet.counts).toEqual({ hadir: 1, tidakHadir: 2, tidakIkut: 3 })
})

test('a tick at 10:00 WITA on ceremony day after a 09:00 ceremony counts as after', async () => {
  // 09:00 WITA on 20 Apr
  const round = await makeRound({ registrationClosesOn: '2026-04-05', ceremonyAt: '2026-04-20T01:00:00.000Z' })
  await at(await student(round.id, { name: 'Ayu', feePaid: true }), round.id, { feePaidAt: '2026-04-20T00:00:00.000Z', joinedAt: '2026-04-01T02:00:00.000Z' }) // 08:00 WITA
  await at(await student(round.id, { name: 'Budi', feePaid: true }), round.id, { feePaidAt: '2026-04-20T02:00:00.000Z', joinedAt: '2026-04-01T02:00:00.000Z' }) // 10:00 WITA
  expect((await sheetOf(round.id)).rows.map((r: Record<string, unknown>) => [r.name, r.preTicked, r.note])).toEqual([
    ['Ayu', true, null],
    ['Budi', false, 'bayar_setelah_upacara'],
  ])
})

test('closing records hadir, tidak_hadir and the automatic Tidak ikut reasons, and names no-shows in the counts', async () => {
  const round = await makeRound(PASSED)
  const ayu = await student(round.id, { name: 'Ayu', feePaid: true })
  const budi = await student(round.id, { name: 'Budi', feePaid: true })
  const citra = await student(round.id, { name: 'Citra' })
  const dewi = await student(round.id, { name: 'Dewi', feePaid: true, owes: 500_000 })
  const eka = await student(round.id, { name: 'Eka', tidakIkut: 'Sakit' })

  // Only a Terdaftar student can be Hadir; the refusal names who, and nothing changes
  const refused = await close(round.id, [ayu.id, citra.id])
  expect(refused.status).toBe(400)
  const error = await errorOf(refused)
  expect(error).toMatchObject({ code: 'HADIR_NOT_ALLOWED', details: { ids: [citra.id] } })
  expect(error.message).toContain(`Citra (${citra.nim})`)
  expect(error.message).toContain('Tanda hadir mereka sudah dihapus')
  expect(error.message).not.toMatch(/muat ulang/i)
  const gone = await close(round.id, [crypto.randomUUID()])
  expect(gone.status).toBe(400)
  expect((await errorOf(gone)).message).not.toMatch(/muat ulang/i)
  expect(defined((await db.select().from(graduationRounds))[0]).closedAt).toBeNull()

  const res = await close(round.id, [ayu.id])
  expect(res.status, await res.clone().text()).toBe(200)
  expect(await res.json()).toMatchObject({ diwisuda: 1, tidakHadir: 1, menunggu: 4, alumni: 5, alumniBatal: 0 })
  const ended = async (s: { profileId: string }) => {
    const e = defined(await entryOf(round.id, s.profileId))
    return [e.outcome, e.tidakIkutReason]
  }
  expect([await ended(ayu), await ended(budi), await ended(citra), await ended(dewi), await ended(eka)]).toEqual([
    ['hadir', null], ['tidak_hadir', null], ['tidak_ikut', 'belum bayar biaya wisuda'], ['tidak_ikut', 'biaya kuliah belum lunas'], ['tidak_ikut', 'Sakit'],
  ])
  expect((await statusOf(ayu.id)).word).toBe('sudah_diwisuda')
  expect(await statusOf(budi.id)).toMatchObject({ word: 'menunggu', waitingBecause: 'tidak_hadir' })
  expect(await statusOf(citra.id)).toMatchObject({ word: 'menunggu', waitingBecause: 'tidak_ikut', tidakIkutReason: 'belum bayar biaya wisuda' })
  // One audit row per student, with what they ended as
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.attendance_recorded'))
  expect(logs.map((l) => [l.entityType, l.entityId, (l.after as { outcome: string }).outcome]).sort()).toEqual(
    [[ayu.id, 'hadir'], [budi.id, 'tidak_hadir'], [citra.id, 'tidak_ikut'], [dewi.id, 'tidak_ikut'], [eka.id, 'tidak_ikut']].map(([id, o]) => ['wisuda_record', id, o]).sort())
  expect(await brokenRules()).toEqual([])

  // The round counts the no-shows apart, and the closed list shows each student's outcome
  const [summary] = (await get('/api/graduation-rounds')).rounds
  expect(summary).toMatchObject({ phase: 'selesai', counts: { sudah_diwisuda: 1, tidak_hadir: 1, tidak_ikut: 3, belum_bayar: 0, terdaftar: 0 } })
  const list = await get(`/api/graduation-rounds/${round.id}/candidates`)
  expect(list.map((c: { name: string; outcome: string; tidakIkutReason: string | null }) => [c.name, c.outcome, c.tidakIkutReason])).toEqual([
    ['Ayu', 'hadir', null], ['Budi', 'tidak_hadir', null], ['Citra', 'tidak_ikut', 'belum bayar biaya wisuda'], ['Dewi', 'tidak_ikut', 'biaya kuliah belum lunas'], ['Eka', 'tidak_ikut', 'Sakit'],
  ])
  expect((await close(round.id, [])).status).toBe(409)
})

test('a paid student not lunas at closing becomes Tidak ikut "biaya kuliah belum lunas" and Koreksi makes them Hadir once lunas', async () => {
  const round = await makeRound(PASSED)
  const dewi = await student(round.id, { name: 'Dewi', feePaid: true, owes: 500_000 })
  expect(await (await close(round.id, [])).json()).toMatchObject({ diwisuda: 0, menunggu: 1 })
  expect(await entryOf(round.id, dewi.profileId)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas' })
  expect((await statusOf(dewi.id)).word).toBe('menunggu')

  // Kasir is read again: still owing, so not yet
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: dewi.nim, name: 'Dewi', totalFee: 20_000_000, paidAmount: 19_500_000 }]
  const owing = await fix(round.id, { id: dewi.id, hadir: true, reason: 'Ia hadir; kasir terlambat mencatat' })
  expect(owing.status).toBe(400)
  const error = await errorOf(owing)
  expect(error.code).toBe('BIAYA_KULIAH_BELUM_LUNAS')
  expect(error.message).toContain('Rp 500.000')
  // The refusal says when kasir's figures it used last came in (Review Focus 3)
  expect(error.details).toEqual({ kasirSyncedAt: expect.any(String) })
  expect(await entryOf(round.id, dewi.profileId)).toMatchObject({ outcome: 'tidak_ikut' })
  // Tidak ikut "biaya kuliah belum lunas" only ever becomes Hadir: its refusal says so, without contradicting itself
  const toAway = await errorOf(await fix(round.id, { id: dewi.id, hadir: false, reason: 'Salah' }))
  expect(toAway).toMatchObject({ code: 'FIX_NOT_ALLOWED', message: `Tercatat Tidak ikut (biaya kuliah belum lunas) di ${round.name}. Koreksinya hanya menjadi Hadir, setelah biaya wisudanya ditandai dibayar dan biaya kuliahnya lunas.` })

  // Kasir now shows lunas: Hadir, read fresh
  fakeKasir.accounts = [{ nim: dewi.nim, name: 'Dewi', totalFee: 20_000_000, paidAmount: 20_000_000 }]
  const fixed = await fix(round.id, { id: dewi.id, hadir: true, reason: 'Ia hadir; kasir terlambat mencatat' })
  expect(fixed.status, await fixed.clone().text()).toBe(204)
  expect(await entryOf(round.id, dewi.profileId)).toMatchObject({ outcome: 'hadir', tidakIkutReason: null })
  expect((await statusOf(dewi.id)).word).toBe('sudah_diwisuda')
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.attendance_fixed')))
  expect([log.entityType, log.entityId, log.before, log.after]).toEqual(['wisuda_record', dewi.id,
    { roundId: round.id, outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas' },
    { roundId: round.id, outcome: 'hadir', tidakIkutReason: null, reason: 'Ia hadir; kasir terlambat mencatat' }])
  expect((await get('/api/graduation-rounds')).rounds[0].counts).toMatchObject({ sudah_diwisuda: 1, tidak_ikut: 0 })
  expect(await brokenRules()).toEqual([])
})

test('Koreksi makes an automatic "belum bayar biaya wisuda" Hadir once the fee is ticked, and never Tidak hadir (owner, 2026-12-09)', async () => {
  const round = await makeRound(PASSED)
  const citra = await student(round.id, { name: 'Citra' })
  await close(round.id, [])
  expect(await entryOf(round.id, citra.profileId)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'belum bayar biaya wisuda' })
  // Paid at the venue, but not ticked yet
  expect((await errorOf(await fix(round.id, { id: citra.id, hadir: true, reason: 'Bayar di tempat' }))).code).toBe('BELUM_BAYAR')
  expect(await errorOf(await fix(round.id, { id: citra.id, hadir: false, reason: 'Salah' }))).toMatchObject({ code: 'FIX_NOT_ALLOWED',
    message: `Tercatat Tidak ikut (belum bayar biaya wisuda) di ${round.name}. Koreksinya hanya menjadi Hadir, setelah biaya wisudanya ditandai dibayar dan biaya kuliahnya lunas.` })
  // The tick belongs to an open gelombang: the next one takes her in, she is ticked there, and Koreksi takes her out
  const next = await (await post('/api/graduation-rounds', { name: 'Gelombang Berikutnya', registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar', ceremonyAt: null, location: null })).json()
  expect((await statusOf(citra.id)).roundId).toBe(next.id)
  expect(await (await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [citra.id] })).json()).toMatchObject({ changed: 1 })
  const fixed = await fix(round.id, { id: citra.id, hadir: true, reason: 'Bayar di tempat' })
  expect(fixed.status, await fixed.clone().text()).toBe(204)
  expect(await statusOf(citra.id)).toMatchObject({ word: 'sudah_diwisuda', roundId: null })
  expect(await brokenRules()).toEqual([])
})

test('Koreksi refuses any other Tidak ikut and refuses after a later gelombang closed', async () => {
  const first = await makeRound({ ...PASSED, name: 'Gelombang 1' })
  const budi = await student(first.id, { name: 'Budi', feePaid: true })
  const citra = await student(first.id, { name: 'Citra' })
  const eka = await student(first.id, { name: 'Eka', tidakIkut: 'Sakit' })
  // Koreksi is for a closed gelombang
  expect((await errorOf(await fix(first.id, { id: budi.id, hadir: false, reason: 'Salah' }))).code).toBe('ROUND_NOT_CLOSED')
  await close(first.id, [budi.id])
  // Citra's "belum bayar biaya wisuda" waits for the tick (the test below); Eka's own reason never changes
  expect((await errorOf(await fix(first.id, { id: citra.id, hadir: true, reason: 'Ternyata hadir' }))).code).toBe('BELUM_BAYAR')
  const res = await fix(first.id, { id: eka.id, hadir: true, reason: 'Ternyata hadir' })
  expect(res.status).toBe(400)
  expect((await errorOf(res)).code).toBe('FIX_NOT_ALLOWED')
  expect((await fix(first.id, { id: crypto.randomUUID(), hadir: true, reason: 'X' })).status).toBe(404)

  const second = await makeRound({ ...PASSED, name: 'Gelombang 2' })
  expect((await close(second.id, [])).status).toBe(200)
  const late = await fix(first.id, { id: budi.id, hadir: false, reason: 'Ternyata tidak hadir' })
  expect(late.status).toBe(409)
  const error = await errorOf(late)
  // The record stays as it is; Budi sat in no later gelombang, so nothing else is offered
  expect(error).toMatchObject({ code: 'LATER_ROUND_CLOSED', message: 'Kehadiran di Gelombang 1 tetap seperti tercatat: Gelombang 2 sudah ditutup.' })
  expect(await entryOf(first.id, budi.profileId)).toMatchObject({ outcome: 'hadir' })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.attendance_fixed'))).toEqual([])
})

test('after a later gelombang closed, Koreksi points to the gelombang where it still works, and only there', async () => {
  const first = await makeRound({ ...PASSED, name: 'Gelombang 1' })
  const dewi = await student(first.id, { name: 'Dewi', feePaid: true })
  await close(first.id, [])
  // Tidak hadir, so Dewi waited and sat in Gelombang 2 too, which has closed since
  const second = await makeRound({ ...PASSED, name: 'Gelombang 2', closed: true })
  await db.insert(wisudaEntries).values({ roundId: second.id, studentProfileId: dewi.profileId, joinedAt: new Date(), outcome: 'tidak_hadir' })
  const late = () => fix(first.id, { id: dewi.id, hadir: true, reason: 'Ternyata hadir' })
  expect(await errorOf(await late())).toEqual({ code: 'LATER_ROUND_CLOSED',
    message: 'Kehadiran di Gelombang 1 tetap seperti tercatat: Gelombang 2 sudah ditutup. Bila kehadirannya di Gelombang 2 salah, koreksi di sana.' })
  // Once a gelombang closes after Gelombang 2, Koreksi can't reach it either, so it is no longer offered
  await makeRound({ ...PASSED, name: 'Gelombang 3', closed: true })
  expect(await errorOf(await late())).toEqual({ code: 'LATER_ROUND_CLOSED', message: 'Kehadiran di Gelombang 1 tetap seperti tercatat: Gelombang 2 sudah ditutup.' })
})

test('a no-show flipped by Koreksi joins the open gelombang', async () => {
  const first = await makeRound({ name: 'Gelombang 1', registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })
  const ayu = await lulus('Ayu')
  expect((await (await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [ayu.id] })).json()).changed).toBe(1)
  await pass(first.id)
  expect((await close(first.id, [ayu.id])).status).toBe(200)
  const next = await post('/api/graduation-rounds', { name: 'Gelombang 2', registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar', ceremonyAt: null, location: null })
  expect(next.status).toBe(201)
  const { id: nextId } = await next.json()

  const res = await fix(first.id, { id: ayu.id, hadir: false, reason: 'Salah centang; ia tidak datang' })
  expect(res.status, await res.clone().text()).toBe(204)
  expect(await entryOf(first.id, ayu.profileId)).toMatchObject({ outcome: 'tidak_hadir' })
  // Like Ikutkan wisuda lagi: by the laporan day, into the open gelombang, with the tick carried (Terdaftar)
  expect(await statusOf(ayu.id)).toMatchObject({ word: 'terdaftar', roundId: nextId })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.attendance_fixed')))
  expect(log.after).toMatchObject({ outcome: 'tidak_hadir', joinedRoundId: nextId })
  expect(await brokenRules()).toEqual([])

  // And back to Hadir: out of the open gelombang again
  expect((await fix(first.id, { id: ayu.id, hadir: true, reason: 'Ternyata hadir' })).status).toBe(204)
  expect(await statusOf(ayu.id)).toMatchObject({ word: 'sudah_diwisuda', roundId: null })
  expect(await entryOf(nextId, ayu.profileId)).toBeUndefined()
  expect(await brokenRules()).toEqual([])
})

const undo = async (auditIds: string[]) => (await post('/api/graduation-candidates/undo', { auditIds })).json()

test('Urungkan of a tick never takes it back once the student is Sudah diwisuda', async () => {
  const round = await makeRound({ name: 'Gelombang 1', registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })
  const ayu = await lulus('Ayu')
  const ticked = await (await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [ayu.id] })).json()
  await pass(round.id)
  await close(round.id, [ayu.id])
  expect(await undo(ticked.undo)).toMatchObject({ changed: 0, skipped: [{ id: ayu.id, reason: 'SUDAH_DIWISUDA' }] })
  expect((await statusOf(ayu.id)).feePaidAt).not.toBeNull()
})

test('Urungkan of a step from before Koreksi kehadiran made the student Hadir is refused', async () => {
  const round = await makeRound({ name: 'Gelombang 1', registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })
  const budi = await lulus('Budi')
  expect((await (await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids: [budi.id] })).json()).changed).toBe(1)
  await pass(round.id)
  await close(round.id, [])
  // Tidak hadir, waiting with no gelombang open: Batal wisuda, then Ikutkan wisuda lagi, then Koreksi makes him Hadir
  expect((await (await post('/api/graduation-candidates/actions', { action: 'batal', ids: [budi.id], reason: 'Salah klik' })).json()).changed).toBe(1)
  const back = await (await post('/api/graduation-candidates/actions', { action: 'ikutkan_wisuda', ids: [budi.id] })).json()
  expect((await fix(round.id, { id: budi.id, hadir: true, reason: 'Ternyata hadir' })).status).toBe(204)
  // Its step left no gelombang to compare, so only the word stops it: Urungkan would make a graduate Batal wisuda
  expect(await undo(back.undo)).toMatchObject({ changed: 0, skipped: [{ id: budi.id, reason: 'SUDAH_DIWISUDA' }] })
  expect(await statusOf(budi.id)).toMatchObject({ word: 'sudah_diwisuda', feePaidAt: expect.any(Date) })
  expect(defined((await db.select().from(wisudaRecords).where(eq(wisudaRecords.id, budi.id)))[0]).batalAt).toBeNull()
  expect(await brokenRules()).toEqual([])
})

test('Koreksi to Hadir needs the fee tick and no Batal wisuda', async () => {
  const round = await makeRound(PASSED)
  const budi = await student(round.id, { name: 'Budi', feePaid: true })
  const citra = await student(round.id, { name: 'Citra', feePaid: true })
  await close(round.id, [])
  expect((await (await post('/api/graduation-candidates/actions', { action: 'hapus_tanda_bayar', ids: [budi.id] })).json()).changed).toBe(1)
  expect((await (await post('/api/graduation-candidates/actions', { action: 'batal', ids: [citra.id], reason: 'Pindah kota' })).json()).changed).toBe(1)
  expect((await errorOf(await fix(round.id, { id: budi.id, hadir: true, reason: 'Hadir' }))).code).toBe('BELUM_BAYAR')
  expect((await errorOf(await fix(round.id, { id: citra.id, hadir: true, reason: 'Hadir' }))).code).toBe('BATAL_WISUDA')
  // Already Tidak hadir: nothing to change
  expect((await errorOf(await fix(round.id, { id: citra.id, hadir: false, reason: 'Tidak hadir' }))).code).toBe('FIX_NOT_ALLOWED')
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.attendance_fixed'))).toEqual([])
})

const alumniOf = async (profileId: string) => {
  const p = firstRow(await db.select().from(studentProfiles).where(eq(studentProfiles.id, profileId)))
  return [p.alumniStatus, p.alumniSince]
}

test('closing makes Alumni of every entry and every Batal student without one, and counts them apart', async () => {
  const round = await makeRound(PASSED)
  const ayu = await student(round.id, { name: 'Ayu', feePaid: true })
  const budi = await student(round.id, { name: 'Budi', tidakIkut: 'Kerja', alumni: 'landbase' })
  const citra = await student(round.id, { name: 'Citra' })
  const xena = await student(null, { name: 'Xena', batal: 'Tidak akan ikut' })
  const yoga = await student(null, { name: 'Yoga', batal: 'Sudah berlayar', alumni: 'on_board' })
  // The confirm step reads the two counts first
  expect(await sheetOf(round.id)).toMatchObject({ alumni: 2, alumniBatal: 1 })
  expect(await (await close(round.id, [ayu.id])).json()).toMatchObject({ diwisuda: 1, tidakHadir: 0, menunggu: 2, alumni: 2, alumniBatal: 1 })
  const today = witaDate(new Date())
  expect([await alumniOf(ayu.profileId), await alumniOf(citra.profileId), await alumniOf(xena.profileId)]).toEqual([['alumni', today], ['alumni', today], ['alumni', today]])
  expect([await alumniOf(budi.profileId), await alumniOf(yoga.profileId)]).toEqual([['landbase', '2026-02-01'], ['on_board', '2026-02-01']])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated'))).toHaveLength(3)
})

test('Hapus gelombang before the ceremony returns everyone to waiting with their ticks', async () => {
  const round = await makeRound({ registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })
  const ayu = await student(round.id, { name: 'Ayu', feePaid: true })
  const budi = await student(round.id, { name: 'Budi', tidakIkut: 'Sakit' })
  await student(round.id, { name: 'Citra' })
  const del = async (id: string) => call(app, 'DELETE', `/api/graduation-rounds/${id}`, { cookie: await cookieFor(app) })
  const res = await del(round.id)
  expect(res.status, await res.clone().text()).toBe(200)
  expect(await res.json()).toEqual({ returned: 3, tidakIkutDropped: 1 })
  expect(await db.select().from(graduationRounds)).toEqual([])
  expect(await statusOf(ayu.id)).toMatchObject({ word: 'menunggu', waitingBecause: 'belum_ada_gelombang', feePaidAt: expect.any(Date) })
  expect(await statusOf(budi.id)).toMatchObject({ word: 'menunggu', tidakIkutReason: null })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_deleted')))
  expect([log.entityId, log.before]).toEqual([round.id, expect.objectContaining({ name: round.name, returned: 3, tidakIkutDropped: 1, returnedNims: expect.arrayContaining([expect.any(String)]) })])
  expect((log.before as { returnedNims: string[] }).returnedNims).toHaveLength(3)

  // Only before the ceremony, and never once closed
  const passed = await makeRound({ ...PASSED, name: 'Lewat' })
  expect((await errorOf(await del(passed.id))).code).toBe('ROUND_CEREMONY_PASSED')
  await close(passed.id, [])
  expect((await errorOf(await del(passed.id))).code).toBe('ROUND_CLOSED')
  expect((await del(crypto.randomUUID())).status).toBe(404)
})

test('the phase is upacara_lewat after the ceremony until closed', async () => {
  await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const round = await makeRound({ registrationClosesOn: '2027-03-31', ceremonyAt: '2027-04-20T01:00:00.000Z' })
  const phases = async (iso: string) => (await listRounds(new Date(iso))).rounds.map((r) => [r.name, r.phase])
  expect(await phases('2027-03-31T15:59:00Z')).toEqual([['Gelombang 1 · 2027', 'pendaftaran_dibuka'], ['Gelombang 2 · 2026', 'selesai']]) // 23:59 WITA
  expect(defined((await phases('2027-03-31T16:00:00Z'))[0])[1]).toBe('pendaftaran_ditutup') // 00:00 WITA the next day
  expect(defined((await phases('2027-04-20T00:59:00Z'))[0])[1]).toBe('pendaftaran_ditutup')
  expect(defined((await phases('2027-04-20T01:00:00Z'))[0])[1]).toBe('upacara_lewat')
  await db.update(graduationRounds).set({ closedAt: new Date('2027-04-22T02:00:00Z') }).where(eq(graduationRounds.id, round.id))
  expect(defined((await phases('2027-04-23T01:00:00Z'))[0])[1]).toBe('selesai')
})

test('a ceremony before Pendaftaran tutup is refused', async () => {
  const body = { name: 'Gelombang 1 · 2027', registrationClosesOn: '2027-03-31', paymentInstructions: 'Bayar', location: null }
  // 23:59 WITA on 30 Mar
  const early = await post('/api/graduation-rounds', { ...body, ceremonyAt: '2027-03-30T15:59:00.000Z' })
  expect(early.status).toBe(400)
  expect(await errorOf(early)).toMatchObject({ code: 'CEREMONY_BEFORE_REGISTRATION', message: 'Tanggal upacara harus pada atau setelah Pendaftaran tutup (31 Mar 2027).' })
  // 00:00 WITA on 31 Mar: the same day is allowed
  const made = await post('/api/graduation-rounds', { ...body, ceremonyAt: '2027-03-30T16:00:00.000Z' })
  expect(made.status, await made.clone().text()).toBe(201)
  const { id } = await made.json()
  const patch = async (json: object) => call(app, 'PATCH', `/api/graduation-rounds/${id}`, { cookie: await cookieFor(app), json })
  expect((await errorOf(await patch({ registrationClosesOn: '2027-04-01' }))).code).toBe('CEREMONY_BEFORE_REGISTRATION')
  expect((await errorOf(await patch({ ceremonyAt: '2027-03-01T01:00:00.000Z' }))).code).toBe('CEREMONY_BEFORE_REGISTRATION')
  // Both moved in one request
  expect((await patch({ registrationClosesOn: '2027-02-28', ceremonyAt: '2027-03-01T01:00:00.000Z' })).status).toBe(200)
  // The ceremony and the place may be left out until staff know them (refused here only because one gelombang is open)
  expect((await errorOf(await post('/api/graduation-rounds', { name: 'Tanpa upacara', registrationClosesOn: '2027-03-31', paymentInstructions: 'Bayar' }))).code).toBe('ROUND_STILL_OPEN')
})

test('with kasir down the attendance sheet uses the stored figures and carries kasirSyncedAt', async () => {
  const round = await makeRound(PASSED)
  const dewi = await student(round.id, { name: 'Dewi', feePaid: true, owes: 500_000 })
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: dewi.nim, name: 'Dewi', totalFee: 20_000_000, paidAmount: 19_500_000 }]
  const first = await sheetOf(round.id)
  expect(first.kasirSyncedAt).toEqual(expect.any(String))
  // Kasir now has it lunas, but can't be reached: the stored copy decides, and says how old it is
  fakeKasir.accounts = [{ nim: dewi.nim, name: 'Dewi', totalFee: 20_000_000, paidAmount: 20_000_000 }]
  fakeKasir.down = true
  const calls = fakeKasir.calls
  const sheet = await sheetOf(round.id)
  expect(fakeKasir.calls).toBeGreaterThan(calls)
  expect(sheet).toMatchObject({ kasirSyncedAt: first.kasirSyncedAt, rows: [{ word: 'belum_lunas', canAttend: false, sisa: 500_000 }] })
  expect((await get('/api/graduation-rounds')).rounds[0].kasirSyncedAt).toBe(first.kasirSyncedAt)
  const closed = await close(round.id, [])
  expect(await closed.json()).toMatchObject({ menunggu: 1, kasirSyncedAt: first.kasirSyncedAt })
  expect(await entryOf(round.id, dewi.profileId)).toMatchObject({ tidakIkutReason: 'biaya kuliah belum lunas' })
})

// The cells themselves, so a number is checked as a number
async function cells(res: Response) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await res.arrayBuffer())
  const out: ExcelJS.CellValue[][] = []
  defined(wb.worksheets[0]).eachRow((row) => out.push((row.values as ExcelJS.CellValue[]).slice(1)))
  return out
}

test('the Excel download is named for the gelombang and filter, with biaya kuliah in two columns, and none on a closed gelombang', async () => {
  const round = await makeRound({ name: 'Gelombang 1 · 2027', registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })
  await student(round.id, { name: 'Komang' })
  await student(round.id, { name: 'Made', feePaid: true, owes: 4_500_000 })
  const download = async (query = '') => call(app, 'GET', `/api/graduation-rounds/${round.id}/export${query}`, { cookie: await cookieFor(app) })

  const filtered = await download('?word=belum_lunas')
  expect(filtered.headers.get('content-disposition')).toBe('attachment; filename="wisuda-gelombang-1-2027-belum-lunas.xlsx"')
  const filteredCells = await cells(filtered)
  const header = filteredCells[0]
  const made = defined(filteredCells[1], 'Made\'s row')
  expect(header).toEqual(['NIM', 'Nama', 'Jurusan', 'Program', 'No HP', 'Biaya kuliah', 'Sisa biaya kuliah', 'Biaya wisuda', 'Status wisuda', 'Alasan'])
  expect(made.slice(1, 9)).toEqual(['Made', 'FBS', 'D1', '081234567890', 'Belum lunas', 4_500_000, 'Sudah', 'Biaya kuliah belum lunas'])
  const all = await download()
  expect(all.headers.get('content-disposition')).toBe('attachment; filename="wisuda-gelombang-1-2027.xlsx"')
  expect((await readXlsx(all)).slice(1).map((r) => r.slice(1, 9))).toEqual([
    ['Komang', 'FBS', 'D1', '081234567890', 'Lunas', '', 'Belum', 'Belum bayar'],
    ['Made', 'FBS', 'D1', '081234567890', 'Belum lunas', '4500000', 'Sudah', 'Biaya kuliah belum lunas'],
  ])
  expect((await readXlsx(await download('?search=made'))).slice(1).map((r) => r[1])).toEqual(['Made'])

  // A closed gelombang: what each student ended as, and no payment figures (they are today's, not the gelombang's)
  await db.update(graduationRounds).set(PASSED_DATES).where(eq(graduationRounds.id, round.id))
  expect((await close(round.id, [])).status).toBe(200)
  const closed = await readXlsx(await download())
  expect(closed[0]).toEqual(['NIM', 'Nama', 'Jurusan', 'Program', 'No HP', 'Hasil', 'Alasan'])
  expect(closed.slice(1).map((r) => r.slice(1))).toEqual([
    ['Komang', 'FBS', 'D1', '081234567890', 'Tidak ikut', 'belum bayar biaya wisuda'],
    ['Made', 'FBS', 'D1', '081234567890', 'Tidak ikut', 'biaya kuliah belum lunas'],
  ])

  // The waiting list downloads too
  const waiting = await call(app, 'GET', '/api/graduation-candidates/waiting/export', { cookie: await cookieFor(app) })
  expect(waiting.headers.get('content-disposition')).toBe('attachment; filename="wisuda-menunggu.xlsx"')
  const list = await readXlsx(waiting)
  expect(list[0]).toEqual(['NIM', 'Nama', 'Jurusan', 'Program', 'No HP', 'Menunggu karena', 'Biaya wisuda'])
  expect(list.slice(1).map((r) => r.slice(1))).toEqual([
    ['Komang', 'FBS', 'D1', '081234567890', 'Tidak ikut Gelombang 1 · 2027 (belum bayar biaya wisuda)', 'Belum'],
    ['Made', 'FBS', 'D1', '081234567890', 'Tidak ikut Gelombang 1 · 2027 (biaya kuliah belum lunas)', 'Sudah'],
  ])
})

// SAK-101: both Wisuda downloads follow the sort on screen, and the Menunggu one the search box too
test('the Wisuda downloads follow the sort and search on screen', async () => {
  const round = await makeRound({ name: 'Gelombang 1 · 2027', registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })
  await student(round.id, { name: 'Komang' })
  await student(round.id, { name: 'Ayu', feePaid: true, owes: 4_500_000 })
  const names = async (path: string) => (await readXlsx(await call(app, 'GET', path, { cookie: await cookieFor(app) }))).slice(1).map((r) => r[1])
  expect(await names(`/api/graduation-rounds/${round.id}/export?sort=name`)).toEqual(['Ayu', 'Komang'])
  expect(await names(`/api/graduation-rounds/${round.id}/export?sort=name&dir=desc`)).toEqual(['Komang', 'Ayu'])
  await db.update(graduationRounds).set(PASSED_DATES).where(eq(graduationRounds.id, round.id))
  expect((await close(round.id, [])).status).toBe(200)
  expect(await names('/api/graduation-candidates/waiting/export?sort=name')).toEqual(['Ayu', 'Komang'])
  expect(await names('/api/graduation-candidates/waiting/export?search=ayu')).toEqual(['Ayu'])
})

test('closing marks the reasons it writes itself, so a staff reason with the same words is never corrected to Hadir', async () => {
  const round = await makeRound({ ...PASSED, name: 'Gelombang 1' })
  const auto = await student(round.id, { name: 'Ayu', feePaid: true, owes: 4_500_000 })
  const typed = await student(round.id, { name: 'Budi', tidakIkut: 'biaya kuliah belum lunas' })
  const unpaid = await student(round.id, { name: 'Citra' })
  expect((await close(round.id, [])).status).toBe(200)
  expect(await entryOf(round.id, auto.profileId)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas', tidakIkutAuto: true })
  expect(await entryOf(round.id, unpaid.profileId)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'belum bayar biaya wisuda', tidakIkutAuto: true })
  expect(await entryOf(round.id, typed.profileId)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas', tidakIkutAuto: false })
  // The closed list says which ones Koreksi takes, so the page offers it only there
  const list = await get(`/api/graduation-rounds/${round.id}/candidates`)
  expect(list.map((c: { name: string; correctable: boolean }) => [c.name, c.correctable])).toEqual([['Ayu', true], ['Budi', false], ['Citra', true]])
  // Kasir now shows everyone lunas
  await ownerDb.execute(sql`update students set paid_amount = total_fee`)
  const refused = await fix(round.id, { id: typed.id, hadir: true, reason: 'Ternyata lunas' })
  expect(refused.status).toBe(400)
  expect(await errorOf(refused)).toMatchObject({ code: 'FIX_NOT_ALLOWED', message: expect.stringContaining('Tercatat Tidak ikut (biaya kuliah belum lunas)') })
  // The automatic one is corrected, and the marker goes with the outcome
  expect((await fix(round.id, { id: auto.id, hadir: true, reason: 'Ternyata lunas' })).status).toBe(204)
  expect(await entryOf(round.id, auto.profileId)).toMatchObject({ outcome: 'hadir', tidakIkutReason: null, tidakIkutAuto: false })
})

// The flag decides, never the words: an entry closed before a rewording keeps its old reason and is still corrected
test('Koreksi takes an automatic Tidak ikut whatever its saved reason says', async () => {
  const round = await makeRound({ ...PASSED, name: 'Gelombang 1' })
  const auto = await student(round.id, { name: 'Ayu', feePaid: true, owes: 4_500_000 })
  expect((await close(round.id, [])).status).toBe(200)
  await db.update(wisudaEntries).set({ tidakIkutReason: 'kata-kata lama' }).where(eq(wisudaEntries.studentProfileId, auto.profileId))
  expect((await get(`/api/graduation-rounds/${round.id}/candidates`)).map((c: { correctable: boolean }) => c.correctable)).toEqual([true])
  expect(await errorOf(await fix(round.id, { id: auto.id, hadir: false, reason: 'Salah' }))).toMatchObject({ code: 'FIX_NOT_ALLOWED',
    message: 'Tercatat Tidak ikut (kata-kata lama) di Gelombang 1. Koreksinya hanya menjadi Hadir, setelah biaya wisudanya ditandai dibayar dan biaya kuliahnya lunas.' })
  await ownerDb.execute(sql`update students set paid_amount = total_fee`)
  const fixed = await fix(round.id, { id: auto.id, hadir: true, reason: 'Ternyata lunas' })
  expect(fixed.status, await fixed.clone().text()).toBe(204)
  expect(await entryOf(round.id, auto.profileId)).toMatchObject({ outcome: 'hadir', tidakIkutReason: null, tidakIkutAuto: false })
})

test('the pointer to a later gelombang is offered only where Koreksi would take that entry', async () => {
  const first = await makeRound({ ...PASSED, name: 'Gelombang 1' })
  const away = await student(first.id, { name: 'Ayu', feePaid: true })
  const typed = await student(first.id, { name: 'Budi', feePaid: true })
  const auto = await student(first.id, { name: 'Citra', feePaid: true })
  await close(first.id, [])
  const second = await makeRound({ ...PASSED, name: 'Gelombang 2', closed: true })
  for (const [s, e] of [[away, { outcome: 'tidak_hadir' }], [typed, { outcome: 'tidak_ikut', tidakIkutReason: 'Sakit' }], [auto, { outcome: 'tidak_ikut', tidakIkutReason: 'biaya kuliah belum lunas', tidakIkutAuto: true }]] as const) {
    await db.insert(wisudaEntries).values({ roundId: second.id, studentProfileId: s.profileId, joinedAt: new Date(), ...e })
  }
  const late = async (s: { id: string }) => (await errorOf(await fix(first.id, { id: s.id, hadir: true, reason: 'Ternyata hadir' }))).message
  const pointer = ' Bila kehadirannya di Gelombang 2 salah, koreksi di sana.'
  expect(await late(away)).toContain(pointer)
  // Koreksi would refuse Budi's own typed reason there, and the gelombang's own refusal says the same
  expect(await late(typed)).not.toContain(pointer)
  expect(await late(auto)).toContain(pointer)
})

test('a closed gelombang is filtered by what each student ended as, not by today\'s word', async () => {
  const round = await makeRound({ ...PASSED, name: 'Gelombang 1', closed: true })
  const names: [string, 'hadir' | 'tidak_hadir' | 'tidak_ikut'][] = [['Ayu', 'hadir'], ['Budi', 'tidak_hadir'], ['Citra', 'tidak_ikut']]
  for (const [name, outcome] of names) {
    const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name, status: 'lulus', alumniStatus: 'alumni' })
    await makeCandidate({ profileId: s.profileId, roundId: round.id, outcome, ...(outcome === 'tidak_ikut' && { tidakIkut: 'Sakit' }) })
  }
  const download = async (query: string) => call(app, 'GET', `/api/graduation-rounds/${round.id}/export${query}`, { cookie: await cookieFor(app) })
  const namesIn = async (query: string) => (await readXlsx(await download(query))).slice(1).map((r) => r[1])
  expect(await namesIn('')).toEqual(['Ayu', 'Budi', 'Citra'])
  expect(await namesIn('?word=sudah_diwisuda')).toEqual(['Ayu'])
  expect(await namesIn('?word=tidak_hadir')).toEqual(['Budi'])
  // Citra waits now (menunggu) but ended Tidak ikut: the filter follows the outcome
  expect(await namesIn('?word=tidak_ikut')).toEqual(['Citra'])
  expect(await namesIn('?word=menunggu')).toEqual([])
  expect((await download('?word=tidak_hadir')).headers.get('content-disposition')).toBe('attachment; filename="wisuda-gelombang-1-tidak-hadir.xlsx"')
})
