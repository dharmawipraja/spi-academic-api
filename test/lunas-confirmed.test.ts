import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { students } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeStudent, studentView } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { defined } from '../src/lib/test-support.ts'

// Lunas, dikonfirmasi keuangan (SAK-64, SAK-111): Staf Akademik's tick on one program entry, after keuangan confirms
// the payment. It counts only while kasir has no Total bayar for the student.
const app = createApp()
const tick = async (id: string, confirmed: boolean, role: 'staf_akademik' | 'pimpinan' | 'admin_sistem' = 'staf_akademik') =>
  call(app, 'PUT', `/api/students/${id}/lunas-confirmed`, { cookie: await cookieFor(app, role), json: { confirmed } })
const detail = async (id: string) => (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()
const list = async (qs = '') => studentView(app, qs, await cookieFor(app))
const counts = (facet: { value: string; count: number }[]) => Object.fromEntries(facet.map((f) => [f.value, f.count]))
const wordOf = async (recordId: string) => defined((await db.select({ word: wisudaStatus.word }).from(wisudaStatus).where(eq(wisudaStatus.recordId, recordId)))[0]).word

test('Staf Akademik ticks an entry with no Total bayar as lunas; the student page shows who and when, and the audit log has it', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: null })
  const res = await tick(s.profileId, true)
  expect(res.status, await res.clone().text()).toBe(200)
  const body = await res.json()
  expect(body).toEqual({ lunasConfirmedAt: expect.any(String), lunasConfirmedBy: expect.any(String) })
  expect(await detail(s.profileId)).toMatchObject({ lunasConfirmedAt: body.lunasConfirmedAt, lunasConfirmedBy: body.lunasConfirmedBy })
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.lunas_confirmed'))
  expect(logs).toMatchObject([{ entityType: 'student', entityId: s.profileId, before: { lunasConfirmed: false }, after: { lunasConfirmed: true } }])
})

test('unticking clears it and is in the audit log; ticking twice changes nothing the second time', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: null })
  await tick(s.profileId, true)
  expect((await tick(s.profileId, true)).status).toBe(200)
  const res = await tick(s.profileId, false)
  expect(await res.json()).toEqual({ lunasConfirmedAt: null, lunasConfirmedBy: null })
  expect(await detail(s.profileId)).toMatchObject({ lunasConfirmedAt: null, lunasConfirmedBy: null })
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.lunas_confirmed')).orderBy(auditLogs.id)
  expect(logs.map((l) => l.after)).toEqual([{ lunasConfirmed: true }, { lunasConfirmed: false }])
})

test('a tick is refused once kasir has a Total bayar for the student, as kasir then decides; an untick still works', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: null })
  await tick(s.profileId, true)
  await db.update(students).set({ totalFee: 20_000_000, paidAmount: 0 }).where(eq(students.id, s.studentId))
  const res = await tick(s.profileId, true)
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'KASIR_ADA_TOTAL', message: 'Kasir sudah mencatat Total bayar mahasiswa ini. Lunas dibaca dari kasir, jadi tidak perlu dikonfirmasi.' })
  expect((await tick(s.profileId, false)).status).toBe(200)
})

test('only Staf Akademik may tick; an unknown entry is not found', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', totalFee: null })
  expect((await tick(s.profileId, true, 'pimpinan')).status).toBe(403)
  expect((await tick(s.profileId, true, 'admin_sistem')).status).toBe(403)
  expect((await tick('00000000-0000-4000-8000-000000000000', true)).status).toBe(404)
})

test('a ticked entry is Terdaftar once the wisuda fee is paid; with a Total bayar at kasir that is not paid, the tick no longer counts', async () => {
  const round = await makeRound({ registrationClosesOn: '2099-03-31' })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', totalFee: null })
  const c = await makeCandidate({ profileId: s.profileId, roundId: round.id, feePaid: true })
  expect(await wordOf(c.id)).toBe('belum_lunas')
  await tick(s.profileId, true)
  expect(await wordOf(c.id)).toBe('terdaftar')
  await db.update(students).set({ totalFee: 20_000_000, paidAmount: 19_000_000 }).where(eq(students.id, s.studentId))
  expect(await wordOf(c.id)).toBe('belum_lunas')
})

test('the mahasiswa list counts a ticked entry as Lunas: its filter, its tile and its export say dikonfirmasi keuangan', async () => {
  const a = await makeStudent({ nim: '24FBS1001', name: 'Ayu', jurusan: 'FBS', level: 'd1', totalFee: null })
  await makeStudent({ nim: '24FBS1002', name: 'Budi', jurusan: 'FBS', level: 'd1', totalFee: null })
  await tick(a.profileId, true)
  const r = await list()
  expect(counts(r.facets.payment)).toEqual({ lunas: 1, belum: 0, belum_diisi: 1 })
  expect(r.totals).toMatchObject({ lunas: 1, belumLunas: 0, belumDiisi: 1 })
  expect((await list('?payment=lunas')).items.map((s: { nim: string }) => s.nim)).toEqual(['24FBS1001'])
  expect((await list('?payment=lunas')).items[0]).toMatchObject({ lunasConfirmedAt: expect.any(String) })
})

test('Koreksi kehadiran of a Tidak ikut "biaya kuliah belum lunas" with no Total bayar points to the tick, and goes through once ticked', async () => {
  const round = await makeRound({ name: 'G1', registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z' })
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', totalFee: null })
  const c = await makeCandidate({ profileId: s.profileId, roundId: round.id, feePaid: true })
  const cookie = await cookieFor(app)
  expect((await call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie, json: { hadir: [] } })).status).toBe(200)
  const fix = () => call(app, 'POST', `/api/graduation-rounds/${round.id}/attendance-fix`, { cookie, json: { id: c.id, hadir: true, reason: 'Ia hadir' } })
  const refused = await fix()
  expect(refused.status).toBe(400)
  expect((await refused.json()).error).toMatchObject({ code: 'BIAYA_KULIAH_BELUM_LUNAS',
    message: 'Biaya kuliah belum lunas (Total bayar belum diisi di kasir). Centang Lunas, dikonfirmasi keuangan di halaman mahasiswanya setelah keuangan mengonfirmasi, lalu koreksi kehadirannya.' })
  await tick(s.profileId, true)
  expect((await fix()).status).toBe(204)
})
