import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { uploadLaporan } from '../src/modules/graduation/candidates.ts'
import { graduationCandidates } from '../src/modules/graduation/schema.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { call, cookieFor, createUser, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'

const app = createApp()
const OPEN = { paymentDeadline: '2099-03-31' }
let nim = 1000
// A student in the round; by default biaya kuliah is lunas (Total bayar 20 juta, nothing left) and the fee isn't ticked
const candidate = async (opts: { roundId: string | null; name?: string; totalFee?: number | null; owes?: number; feePaid?: boolean; status?: 'calon' | 'wisuda' | 'tidak_ikut' | 'sudah_diwisuda'; reason?: string }) => {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: opts.name, status: 'lulus', totalFee: opts.totalFee === undefined ? 20_000_000 : opts.totalFee, outstandingBalance: opts.owes ?? 0 })
  return makeCandidate({ profileId: s.profileId, roundId: opts.roundId, feePaid: opts.feePaid, status: opts.status, reason: opts.reason })
}
const act = async (json: object, role: 'staf_akademik' | 'pimpinan' = 'staf_akademik') =>
  call(app, 'POST', '/api/graduation-candidates/actions', { cookie: await cookieFor(app, role), json })
const row = async (id: string) => (await db.select().from(graduationCandidates).where(eq(graduationCandidates.id, id)))[0]

test('Tetapkan Wisuda sets those who qualify and names the rest', async () => {
  const round = await makeRound(OPEN)
  const ready = await candidate({ roundId: round.id, name: 'Ayu', feePaid: true })
  const owes = await candidate({ roundId: round.id, name: 'Budi', feePaid: true, owes: 4_500_000 })
  const unpaid = await candidate({ roundId: round.id, name: 'Citra' })
  const res = await act({ action: 'tetapkan_wisuda', ids: [ready.id, owes.id, unpaid.id] })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    updated: 1,
    skipped: [{ id: owes.id, name: 'Budi', nim: expect.stringMatching(/^24FBS/), reason: 'BIAYA_KULIAH_BELUM_LUNAS' }, { id: unpaid.id, name: 'Citra', nim: expect.stringMatching(/^24FBS/), reason: 'BIAYA_WISUDA_BELUM' }],
  })
  expect((await row(ready.id)).status).toBe('wisuda')
  expect((await row(owes.id)).status).toBe('calon')
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.wisuda_set'))
  expect(log.entityId).toBe(ready.id)
})

test('an empty Total bayar is not lunas; a full scholarship is', async () => {
  const round = await makeRound(OPEN)
  const empty = await candidate({ roundId: round.id, name: 'Dewi', totalFee: null, feePaid: true })
  const scholarship = await candidate({ roundId: round.id, name: 'Eka', totalFee: 0, feePaid: true })
  expect(await (await act({ action: 'tetapkan_wisuda', ids: [empty.id, scholarship.id] })).json()).toEqual({
    updated: 1,
    skipped: [{ id: empty.id, name: 'Dewi', nim: expect.stringMatching(/^24FBS/), reason: 'BIAYA_KULIAH_BELUM_LUNAS' }],
  })
  expect((await row(scholarship.id)).status).toBe('wisuda')
})

test('ids outside the open round are skipped, not changed; the fee can be ticked while waiting', async () => {
  await makeRound(OPEN)
  const waiting = await candidate({ roundId: null, name: 'Fajar' })
  const unknown = '00000000-0000-4000-8000-000000000000'
  expect(await (await act({ action: 'tetapkan_wisuda', ids: [waiting.id, unknown] })).json()).toEqual({
    updated: 0,
    skipped: [{ id: waiting.id, name: 'Fajar', nim: expect.stringMatching(/^24FBS/), reason: 'TIDAK_DI_GELOMBANG_INI' }, { id: unknown, name: '', nim: '', reason: 'TIDAK_DI_GELOMBANG_INI' }],
  })
  expect((await row(waiting.id)).status).toBe('calon')
  expect(await (await act({ action: 'tandai_bayar', ids: [waiting.id] })).json()).toEqual({ updated: 1, skipped: [] })
  expect((await row(waiting.id)).feePaidAt).not.toBeNull()
})

test('a closed round is out of reach', async () => {
  const closed = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  await makeRound(OPEN)
  const done = await candidate({ roundId: closed.id, name: 'Gede', status: 'sudah_diwisuda' })
  expect(await (await act({ action: 'tidak_ikut', ids: [done.id], reason: 'Salah klik' })).json()).toEqual({
    updated: 0,
    skipped: [{ id: done.id, name: 'Gede', nim: expect.stringMatching(/^24FBS/), reason: 'TIDAK_DI_GELOMBANG_INI' }],
  })
  expect((await row(done.id)).status).toBe('sudah_diwisuda')
})

test('Tidak ikut needs a reason and keeps it; each step can be undone', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, feePaid: true })
  expect((await act({ action: 'tidak_ikut', ids: [c.id], reason: '   ' })).status).toBe(422)
  expect((await act({ action: 'tidak_ikut', ids: [c.id] })).status).toBe(422)

  await act({ action: 'tetapkan_wisuda', ids: [c.id] })
  expect(await (await act({ action: 'tidak_ikut', ids: [c.id], reason: '  Sudah bekerja di luar daerah ' })).json()).toEqual({ updated: 1, skipped: [] })
  expect(await row(c.id)).toMatchObject({ status: 'tidak_ikut', reason: 'Sudah bekerja di luar daerah' })
  expect(await (await act({ action: 'batalkan_wisuda', ids: [c.id] })).json()).toEqual({ updated: 0, skipped: [{ id: c.id, name: expect.any(String), nim: expect.stringMatching(/^24FBS/), reason: 'STATUS_TIDAK_SESUAI' }] })

  await act({ action: 'batalkan_tidak_ikut', ids: [c.id] })
  expect(await row(c.id)).toMatchObject({ status: 'calon', reason: null })
  await act({ action: 'tetapkan_wisuda', ids: [c.id] })
  await act({ action: 'batalkan_wisuda', ids: [c.id] })
  expect((await row(c.id)).status).toBe('calon')
  await act({ action: 'tandai_belum_bayar', ids: [c.id] })
  expect((await row(c.id)).feePaidAt).toBeNull()
  const actions = (await db.select({ action: auditLogs.action }).from(auditLogs)).map((l) => l.action).filter((a) => a.startsWith('graduation.'))
  expect(actions).toEqual(['graduation.wisuda_set', 'graduation.tidak_ikut', 'graduation.tidak_ikut_cancelled', 'graduation.wisuda_set', 'graduation.wisuda_cancelled', 'graduation.fee_unpaid'])
})

test('the fee tick stays and Status perkuliahan never changes', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id })
  await act({ action: 'tandai_bayar', ids: [c.id] })
  await act({ action: 'tetapkan_wisuda', ids: [c.id] })
  await act({ action: 'tidak_ikut', ids: [c.id], reason: 'Tidak ada biaya' })
  expect((await row(c.id)).feePaidAt).not.toBeNull()
  const [profile] = await db.select({ status: studentProfiles.status }).from(studentProfiles).where(eq(studentProfiles.id, c.studentProfileId))
  expect(profile.status).toBe('lulus')
})

test('Keluarkan dari wisuda takes the student out, and a new laporan brings them back', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, feePaid: true })
  const cookie = await cookieFor(app)
  const remove = (id: string, json: object) => call(app, 'POST', `/api/graduation-candidates/${id}/remove`, { cookie, json })
  expect((await remove(c.id, { reason: '' })).status).toBe(422)
  expect((await remove(c.id, { reason: 'Laporan salah orang' })).status).toBe(204)
  expect(await row(c.id)).toMatchObject({ status: 'dikeluarkan', roundId: null, reason: 'Laporan salah orang' })

  const staff = await createUser({ roles: ['staf_akademik'] })
  const back = await uploadLaporan({ studentProfileId: c.studentProfileId, file: new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'laporan.pdf') }, { id: staff.id, ip: null })
  expect(back).toMatchObject({ id: c.id, status: 'sudah_bayar', reason: null })
  expect((await row(c.id)).removedFromRoundId).toBeNull()

  const closed = await makeRound({ name: 'Gelombang 2 · 2026', closed: true })
  const done = await candidate({ roundId: closed.id, status: 'sudah_diwisuda' })
  expect((await remove(done.id, { reason: 'X' })).status).toBe(409)
  expect((await remove('00000000-0000-4000-8000-000000000000', { reason: 'X' })).status).toBe(404)
})

test('only Staf Akademik may act', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id })
  expect((await act({ action: 'tandai_bayar', ids: [c.id] }, 'pimpinan')).status).toBe(403)
  const cookie = await cookieFor(app, 'pimpinan')
  expect((await call(app, 'POST', `/api/graduation-candidates/${c.id}/remove`, { cookie, json: { reason: 'X' } })).status).toBe(403)
})

const restore = async (studentProfileId: string, role: 'staf_akademik' | 'pimpinan' = 'staf_akademik') =>
  call(app, 'POST', '/api/graduation-candidates/cancel-removal', { cookie: await cookieFor(app, role), json: { studentProfileId } })

test('Batalkan keluar wisuda puts the student back in the open round as Bisa wisuda, fee tick kept', async () => {
  // Past its deadline: someone taken out by a wrong click still belongs to this round
  const round = await makeRound({ paymentDeadline: '2020-01-31' })
  const c = await candidate({ roundId: round.id, feePaid: true })
  await call(app, 'POST', `/api/graduation-candidates/${c.id}/remove`, { cookie: await cookieFor(app), json: { reason: 'Salah klik' } })
  expect((await restore(c.studentProfileId, 'pimpinan')).status).toBe(403)
  expect((await restore(c.studentProfileId)).status).toBe(204)
  expect(await row(c.id)).toMatchObject({ status: 'calon', roundId: round.id, reason: null, feePaidAt: expect.any(Date) })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.removal_cancelled'))
  expect([log.entityId, log.before, log.after]).toEqual([c.id, { status: 'dikeluarkan', reason: 'Salah klik' }, { status: 'calon', roundId: round.id }])
  // Only a Keluar wisuda student has something to undo
  const again = await restore(c.studentProfileId)
  expect([again.status, (await again.json()).error.code]).toEqual([409, 'NOT_REMOVED'])
  const bare = await makeStudent({ nim: '24FBS9001', jurusan: 'FBS', level: 'd1' })
  expect((await restore(bare.profileId)).status).toBe(404)
})

test('Batalkan keluar wisuda puts a student who was waiting back on the waiting list, not into a round past its deadline', async () => {
  // Uploaded after the deadline, so waiting; taken out by a wrong click; the round is still open but its deadline has passed
  await makeRound({ paymentDeadline: '2020-01-31' })
  const c = await candidate({ roundId: null })
  await call(app, 'POST', `/api/graduation-candidates/${c.id}/remove`, { cookie: await cookieFor(app), json: { reason: 'Salah klik' } })
  expect((await restore(c.studentProfileId)).status).toBe(204)
  expect(await row(c.id)).toMatchObject({ status: 'calon', roundId: null, removedFromRoundId: null })
})

test('Batalkan keluar wisuda puts a waiting student into an open round that still takes new students, as an upload would', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: null })
  await call(app, 'POST', `/api/graduation-candidates/${c.id}/remove`, { cookie: await cookieFor(app), json: { reason: 'Salah klik' } })
  expect((await restore(c.studentProfileId)).status).toBe(204)
  expect(await row(c.id)).toMatchObject({ status: 'calon', roundId: round.id })
})

test('Keluarkan dari wisuda remembers the round the student was in, and Batalkan forgets it', async () => {
  const round = await makeRound({ paymentDeadline: '2020-01-31' })
  const c = await candidate({ roundId: round.id })
  await call(app, 'POST', `/api/graduation-candidates/${c.id}/remove`, { cookie: await cookieFor(app), json: { reason: 'Salah klik' } })
  expect(await row(c.id)).toMatchObject({ status: 'dikeluarkan', roundId: null, removedFromRoundId: round.id })
  await restore(c.studentProfileId)
  expect(await row(c.id)).toMatchObject({ roundId: round.id, removedFromRoundId: null })
})

test('with no open round, Batalkan keluar wisuda leaves the student waiting for the next one', async () => {
  const c = await candidate({ roundId: null })
  await call(app, 'POST', `/api/graduation-candidates/${c.id}/remove`, { cookie: await cookieFor(app), json: { reason: 'Salah klik' } })
  expect((await restore(c.studentProfileId)).status).toBe(204)
  expect(await row(c.id)).toMatchObject({ status: 'calon', roundId: null, reason: null })
  const waiting = await (await call(app, 'GET', '/api/graduation-candidates/waiting', { cookie: await cookieFor(app) })).json()
  expect(waiting.map((w: { id: string }) => w.id)).toEqual([c.id])
})

test('the audit row of each action says what the record was and what it became', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, name: 'Ayu' })
  await act({ action: 'tandai_bayar', ids: [c.id] })
  await act({ action: 'tandai_belum_bayar', ids: [c.id] })
  await act({ action: 'tidak_ikut', ids: [c.id], reason: 'Sakit' })
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.entityId, c.id)).orderBy(auditLogs.id)
  const nim = expect.stringMatching(/^24FBS/)
  expect(logs.map((l) => [l.action, l.before, l.after])).toEqual([
    ['graduation.fee_paid', { status: 'calon', feePaid: false, reason: null }, { status: 'calon', feePaid: true, reason: null, nim }],
    ['graduation.fee_unpaid', { status: 'calon', feePaid: true, reason: null }, { status: 'calon', feePaid: false, reason: null, nim }],
    ['graduation.tidak_ikut', { status: 'calon', feePaid: false, reason: null }, { status: 'tidak_ikut', feePaid: false, reason: 'Sakit', nim }],
  ])
})

test('Tetapkan Wisuda reads kasir first', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, feePaid: true, owes: 1_000 })
  const [p] = await db.select({ nim: students.nim }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(studentProfiles.id, c.studentProfileId))
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: p.nim, name: 'Ayu', totalFee: 20_000_000, paidAmount: 20_000_000 }]
  expect((await (await act({ action: 'tetapkan_wisuda', ids: [c.id] })).json()).updated).toBe(1)
  expect((await row(c.id)).status).toBe('wisuda')
})

test('Tetapkan Wisuda with kasir down decides on the copy', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, feePaid: true, owes: 1_000 })
  fakeKasir.configured = true
  fakeKasir.down = true
  expect((await (await act({ action: 'tetapkan_wisuda', ids: [c.id] })).json()).updated).toBe(0)
  expect((await row(c.id)).status).toBe('calon')
  expect(fakeKasir.calls).toBeGreaterThan(0)
})
