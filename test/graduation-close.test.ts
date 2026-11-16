import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { witaDate } from '../src/lib/time.ts'
import { closeRound } from '../src/modules/graduation/close.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { graduationCandidates, graduationResults, graduationRounds } from '../src/modules/graduation/schema.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import type { AlumniStatus } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeStudent, readXlsx } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'

const app = createApp()
// Closing needs a ceremony that has passed
const OPEN = { paymentDeadline: '2099-03-31', ceremonyAt: '2026-01-10T02:00:00.000Z' }
let nim = 1000
const candidate = async (opts: { roundId: string; name: string; feePaid?: boolean; status?: 'calon' | 'wisuda' | 'tidak_ikut'; reason?: string; owes?: number; alumni?: { alumniStatus: AlumniStatus; workplace?: string; alumniSince?: string } }) => {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: opts.name, totalFee: 20_000_000, outstandingBalance: opts.owes ?? 0, ...(opts.alumni && { status: 'lulus' as const, ...opts.alumni }) })
  return { ...(await makeCandidate({ profileId: s.profileId, roundId: opts.roundId, feePaid: opts.feePaid, status: opts.status, reason: opts.reason })), studentId: s.studentId }
}
const close = async (id: string) => call(app, 'POST', `/api/graduation-rounds/${id}/close`, { cookie: await cookieFor(app) })
const row = async (id: string) => (await db.select().from(graduationCandidates).where(eq(graduationCandidates.id, id)))[0]

test('a round closes only when everyone is Wisuda or Tidak ikut', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Ayu' })
  await candidate({ roundId: round.id, name: 'Budi', status: 'wisuda', feePaid: true })
  const res = await close(round.id)
  expect(res.status).toBe(409)
  // With the NIM, since names repeat
  expect((await res.json()).error).toMatchObject({ code: 'ROUND_NOT_READY', details: { pending: [expect.stringMatching(/^Ayu \(24FBS\d{4}\)$/)], unpaidTuition: [] } })
  expect((await db.select().from(graduationRounds))[0].closedAt).toBeNull()
})

test('a round cannot be closed before its ceremony, or without a ceremony date', async () => {
  const undated = await makeRound({ paymentDeadline: '2099-03-31' })
  await candidate({ roundId: undated.id, name: 'Ayu', status: 'wisuda', feePaid: true })
  const res = await close(undated.id)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('CEREMONY_NOT_PASSED')
  await db.update(graduationRounds).set({ ceremonyAt: new Date('2027-06-12T01:00:00Z') }).where(eq(graduationRounds.id, undated.id))
  const actor = { id: null, ip: null }
  await expect(closeRound(undated.id, actor, new Date('2027-06-12T00:59:00Z'))).rejects.toMatchObject({ code: 'CEREMONY_NOT_PASSED' })
  expect((await row((await db.select().from(graduationCandidates))[0].id)).status).toBe('wisuda')
  expect(await closeRound(undated.id, actor, new Date('2027-06-12T01:00:00Z'))).toMatchObject({ graduated: 1 })
})

test('a Wisuda student who owes biaya kuliah again blocks closing', async () => {
  const round = await makeRound(OPEN)
  const raised = await candidate({ roundId: round.id, name: 'Citra', status: 'wisuda', feePaid: true })
  const cleared = await candidate({ roundId: round.id, name: 'Dewi', status: 'wisuda', feePaid: true })
  await db.update(students).set({ totalFee: 25_000_000 }).where(eq(students.id, raised.studentId))
  await db.update(students).set({ totalFee: null, paidAmount: null }).where(eq(students.id, cleared.studentId))
  const res = await close(round.id)
  expect(res.status).toBe(409)
  expect((await res.json()).error.details).toEqual({ pending: [], unpaidTuition: [expect.stringMatching(/^Citra \(/), expect.stringMatching(/^Dewi \(/)] })
})

test('closing graduates the Wisuda students and moves the rest to waiting, keeping their fee tick', async () => {
  const round = await makeRound(OPEN)
  const graduate = await candidate({ roundId: round.id, name: 'Eka', status: 'wisuda', feePaid: true })
  const skipper = await candidate({ roundId: round.id, name: 'Fajar', status: 'tidak_ikut', feePaid: true, reason: 'Kerja di luar daerah' })
  const res = await close(round.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ graduated: 1, carried: 1, alumni: 2 })

  expect(await row(graduate.id)).toMatchObject({ status: 'sudah_diwisuda', roundId: round.id })
  expect(await row(skipper.id)).toMatchObject({ status: 'calon', roundId: null, reason: null })
  expect((await row(skipper.id)).feePaidAt).not.toBeNull()
  const results = await db.select().from(graduationResults)
  expect(results.map((r) => [r.studentProfileId, r.outcome, r.reason]).sort()).toEqual(
    [[graduate.studentProfileId, 'sudah_diwisuda', null], [skipper.studentProfileId, 'tidak_ikut', 'Kerja di luar daerah']].sort(),
  )
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_closed'))).toHaveLength(1)
  expect((await close(round.id)).status).toBe(409)

  // The next round takes the carried student in, still paid
  const next = await call(app, 'POST', '/api/graduation-rounds', { cookie: await cookieFor(app), json: { name: 'Gelombang 2 · 2027', paymentDeadline: '2099-09-30', paymentInstructions: 'Bayar', ceremonyAt: null, location: null } })
  expect((await next.json()).counts).toMatchObject({ sudahBayar: 1, belumBayar: 0 })
})

test('the close preview answers 404 for an unknown round and 409 for a closed one', async () => {
  const preview = async (id: string) => call(app, 'GET', `/api/graduation-rounds/${id}/close-preview`, { cookie: await cookieFor(app) })
  expect((await preview(crypto.randomUUID())).status).toBe(404)
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Eka', status: 'wisuda', feePaid: true })
  expect((await close(round.id)).status).toBe(200)
  expect((await preview(round.id)).status).toBe(409)
})

test('a closed round keeps its history', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Gede', status: 'wisuda', feePaid: true })
  await candidate({ roundId: round.id, name: 'Intan', status: 'tidak_ikut', reason: 'Tidak ada biaya' })
  await close(round.id)
  const list = await (await call(app, 'GET', `/api/graduation-rounds/${round.id}/candidates`, { cookie: await cookieFor(app) })).json()
  expect(list.map((c: { name: string; status: string; reason: string | null }) => [c.name, c.status, c.reason])).toEqual([
    ['Gede', 'sudah_diwisuda', null],
    ['Intan', 'tidak_ikut', 'Tidak ada biaya'],
  ])
  const rounds = await (await call(app, 'GET', '/api/graduation-rounds', { cookie: await cookieFor(app) })).json()
  expect(rounds.rounds[0]).toMatchObject({ phase: 'selesai', counts: { sudahDiwisuda: 1, tidakIkut: 1 } })
  expect(rounds.waiting).toBe(1)
})

test('the download lists the round as filtered', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Komang' })
  await candidate({ roundId: round.id, name: 'Made', owes: 4_500_000, feePaid: true })
  const res = await call(app, 'GET', `/api/graduation-rounds/${round.id}/export?status=belum_bayar`, { cookie: await cookieFor(app) })
  expect(res.status).toBe(200)
  const rows = await readXlsx(res)
  expect(rows[0]).toEqual(['NIM', 'Nama', 'Jurusan', 'Program', 'No HP', 'Biaya kuliah', 'Biaya wisuda', 'Status wisuda', 'Alasan'])
  expect(rows.slice(1).map((r) => r.slice(1, 8))).toEqual([['Komang', 'FBS', 'D1', '081234567890', 'Lunas', 'Belum', 'Bisa wisuda']])
  const all = await readXlsx(await call(app, 'GET', `/api/graduation-rounds/${round.id}/export`, { cookie: await cookieFor(app) }))
  expect(all.slice(1).map((r) => [r[1], r[5], r[6], r[7]])).toEqual([['Komang', 'Lunas', 'Belum', 'Bisa wisuda'], ['Made', '4500000', 'Sudah', 'Bisa wisuda']])
  // The search box narrows it too, like the page
  const searched = await readXlsx(await call(app, 'GET', `/api/graduation-rounds/${round.id}/export?search=made`, { cookie: await cookieFor(app) }))
  expect(searched.slice(1).map((r) => r[1])).toEqual(['Made'])
})

const alumniOf = async (profileId: string) => {
  const [p] = await db.select().from(studentProfiles).where(eq(studentProfiles.id, profileId))
  return { status: p.alumniStatus, since: p.alumniSince, workplace: p.workplace }
}

test('closing makes everyone Alumni that day, except those staff already placed; the preview says so first', async () => {
  const round = await makeRound(OPEN)
  const eka = await candidate({ roundId: round.id, name: 'Eka', status: 'wisuda', feePaid: true })
  const fajar = await candidate({ roundId: round.id, name: 'Fajar', status: 'tidak_ikut', reason: 'Kerja di luar daerah' })
  const gita = await candidate({ roundId: round.id, name: 'Gita', status: 'wisuda', feePaid: true, alumni: { alumniStatus: 'landbase', workplace: 'The Mulia Resort', alumniSince: '2027-01-05' } })
  const hadi = await makeStudent({ nim: '24FBS2001', jurusan: 'FBS', level: 'd1', name: 'Hadi', status: 'lulus' })
  await makeCandidate({ profileId: hadi.profileId, status: 'dikeluarkan', reason: 'Tidak akan ikut' })

  // Keluar wisuda counts everyone taken out, also Indra who already has a Status alumni and so does not change
  const indra = await makeStudent({ nim: '24FBS2002', jurusan: 'FBS', level: 'd1', name: 'Indra', status: 'lulus', alumniStatus: 'on_board', workplace: 'MSC Cruises', alumniSince: '2027-02-01' })
  await makeCandidate({ profileId: indra.profileId, status: 'dikeluarkan', reason: 'Sudah berlayar' })

  const preview = await call(app, 'GET', `/api/graduation-rounds/${round.id}/close-preview`, { cookie: await cookieFor(app) })
  expect(await preview.json()).toEqual({ wisuda: 2, tidakIkut: 1, keluarWisuda: 2, becomeAlumni: 3, keepAlumni: 1 })

  expect(await (await close(round.id)).json()).toEqual({ graduated: 2, carried: 1, alumni: 3 })
  const today = witaDate(new Date())
  for (const id of [eka.studentProfileId, fajar.studentProfileId, hadi.profileId]) expect(await alumniOf(id)).toEqual({ status: 'alumni', since: today, workplace: null })
  expect(await alumniOf(gita.studentProfileId)).toEqual({ status: 'landbase', since: '2027-01-05', workplace: 'The Mulia Resort' })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated'))).toHaveLength(3)
})

test('a later close leaves an earlier Status alumni alone', async () => {
  const first = await makeRound({ ...OPEN, name: 'Gelombang 1' })
  const skipper = await candidate({ roundId: first.id, name: 'Fajar', status: 'tidak_ikut', feePaid: true, reason: 'Sakit' })
  const out = await makeStudent({ nim: '24FBS2001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await makeCandidate({ profileId: out.profileId, status: 'dikeluarkan', reason: 'Tidak akan ikut' })
  await closeRound(first.id, { id: null, ip: null }, new Date('2027-07-20T02:00:00Z'))
  const second = await makeRound({ ...OPEN, name: 'Gelombang 2' })
  await db.update(graduationCandidates).set({ roundId: second.id, status: 'wisuda' }).where(eq(graduationCandidates.id, skipper.id))
  expect(await closeRound(second.id, { id: null, ip: null }, new Date('2028-01-15T02:00:00Z'))).toEqual({ graduated: 1, carried: 0, alumni: 0 })
  expect((await alumniOf(skipper.studentProfileId)).since).toBe('2027-07-20')
  expect((await alumniOf(out.profileId)).since).toBe('2027-07-20')
})

test('the close preview and close read kasir first', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, name: 'Ayu', status: 'wisuda', feePaid: true, owes: 1_000 })
  const [s] = await db.select({ nim: students.nim }).from(students).where(eq(students.id, c.studentId))
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: s.nim, name: 'Ayu', totalFee: 20_000_000, paidAmount: 20_000_000 }]
  const preview = await call(app, 'GET', `/api/graduation-rounds/${round.id}/close-preview`, { cookie: await cookieFor(app) })
  expect(preview.status).toBe(200)
  expect((await preview.json()).wisuda).toBe(1)
  // The copy owes again; the close reads kasir itself
  await db.update(students).set({ totalFee: 20_000_000, paidAmount: 0 }).where(eq(students.id, c.studentId))
  expect((await close(round.id)).status).toBe(200)
})

test('closing with kasir down decides on the copy', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Ayu', status: 'wisuda', feePaid: true, owes: 1_000 })
  fakeKasir.configured = true
  fakeKasir.down = true
  expect((await close(round.id)).status).toBe(409)
})
