import { expect, test } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { witaDate } from '../src/lib/time.ts'
import { closeRound } from '../src/modules/graduation/close.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import type { AlumniStatus } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeStudent, readXlsx } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'

const app = createApp()
// Closing needs a ceremony that has passed
const OPEN = { registrationClosesOn: '2099-03-31', ceremonyAt: '2026-01-10T02:00:00.000Z' }
let nim = 1000
// feePaid on a lunas student is Terdaftar; tidakIkut is Tidak ikut with that reason
const candidate = async (opts: { roundId: string; name: string; feePaid?: boolean; tidakIkut?: string; owes?: number; alumni?: { alumniStatus: AlumniStatus; workplace?: string; alumniSince?: string } }) => {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: opts.name, totalFee: 20_000_000, outstandingBalance: opts.owes ?? 0, ...(opts.alumni && { status: 'lulus' as const, ...opts.alumni }) })
  return { ...(await makeCandidate({ profileId: s.profileId, roundId: opts.roundId, feePaid: opts.feePaid, tidakIkut: opts.tidakIkut })), studentId: s.studentId }
}
const close = async (id: string) => call(app, 'POST', `/api/graduation-rounds/${id}/close`, { cookie: await cookieFor(app) })
const wordOf = async (id: string) => (await db.select({ word: wisudaStatus.word }).from(wisudaStatus).where(eq(wisudaStatus.recordId, id)))[0].word
const entryOf = async (profileId: string, roundId: string) =>
  (await db.select().from(wisudaEntries).where(and(eq(wisudaEntries.studentProfileId, profileId), eq(wisudaEntries.roundId, roundId))))[0]

test('a round closes only when everyone is Terdaftar or Tidak ikut (until attendance closing replaces this)', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Ayu' })
  await candidate({ roundId: round.id, name: 'Budi', feePaid: true })
  const res = await close(round.id)
  expect(res.status).toBe(409)
  // With the NIM, since names repeat
  expect((await res.json()).error).toMatchObject({ code: 'ROUND_NOT_READY', details: { pending: [expect.stringMatching(/^Ayu \(24FBS\d{4}\)$/)], unpaidTuition: [] } })
  expect((await db.select().from(graduationRounds))[0].closedAt).toBeNull()
})

test('a round cannot be closed before its ceremony, or without a ceremony date', async () => {
  const undated = await makeRound({ registrationClosesOn: '2099-03-31' })
  const ayu = await candidate({ roundId: undated.id, name: 'Ayu', feePaid: true })
  const res = await close(undated.id)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('CEREMONY_NOT_PASSED')
  await db.update(graduationRounds).set({ ceremonyAt: new Date('2027-06-12T01:00:00Z') }).where(eq(graduationRounds.id, undated.id))
  const actor = { id: null, ip: null }
  await expect(closeRound(undated.id, actor, new Date('2027-06-12T00:59:00Z'))).rejects.toMatchObject({ code: 'CEREMONY_NOT_PASSED' })
  expect(await wordOf(ayu.id)).toBe('terdaftar')
  expect(await closeRound(undated.id, actor, new Date('2027-06-12T01:00:00Z'))).toMatchObject({ graduated: 1 })
})

test('a ticked student who owes biaya kuliah again blocks closing', async () => {
  const round = await makeRound(OPEN)
  const raised = await candidate({ roundId: round.id, name: 'Citra', feePaid: true })
  const cleared = await candidate({ roundId: round.id, name: 'Dewi', feePaid: true })
  await db.update(students).set({ totalFee: 25_000_000 }).where(eq(students.id, raised.studentId))
  await db.update(students).set({ totalFee: null, paidAmount: null }).where(eq(students.id, cleared.studentId))
  const res = await close(round.id)
  expect(res.status).toBe(409)
  expect((await res.json()).error.details).toEqual({ pending: [], unpaidTuition: [expect.stringMatching(/^Citra \(/), expect.stringMatching(/^Dewi \(/)] })
})

test('closing graduates the Terdaftar students and moves the rest to waiting, keeping their fee tick', async () => {
  const round = await makeRound(OPEN)
  const graduate = await candidate({ roundId: round.id, name: 'Eka', feePaid: true })
  const skipper = await candidate({ roundId: round.id, name: 'Fajar', feePaid: true, tidakIkut: 'Kerja di luar daerah' })
  const res = await close(round.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ graduated: 1, carried: 1, alumni: 2 })

  expect(await entryOf(graduate.studentProfileId, round.id)).toMatchObject({ outcome: 'hadir', tidakIkutReason: null })
  expect(await entryOf(skipper.studentProfileId, round.id)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'Kerja di luar daerah' })
  expect([await wordOf(graduate.id), await wordOf(skipper.id)]).toEqual(['sudah_diwisuda', 'menunggu'])
  expect((await db.select().from(wisudaRecords).where(eq(wisudaRecords.id, skipper.id)))[0].feePaidAt).not.toBeNull()
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_closed'))).toHaveLength(1)
  expect((await close(round.id)).status).toBe(409)

  // The next round takes the carried student in, still paid: Terdaftar at once
  const next = await call(app, 'POST', '/api/graduation-rounds', { cookie: await cookieFor(app), json: { name: 'Gelombang 2 · 2027', registrationClosesOn: '2099-09-30', paymentInstructions: 'Bayar', ceremonyAt: null, location: null } })
  expect((await next.json()).counts).toEqual({ belumBayar: 0, belumLunas: 0, terdaftar: 1, tidakIkut: 0, sudahDiwisuda: 0 })
})

test('the close preview answers 404 for an unknown round and 409 for a closed one', async () => {
  const preview = async (id: string) => call(app, 'GET', `/api/graduation-rounds/${id}/close-preview`, { cookie: await cookieFor(app) })
  expect((await preview(crypto.randomUUID())).status).toBe(404)
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Eka', feePaid: true })
  expect((await close(round.id)).status).toBe(200)
  expect((await preview(round.id)).status).toBe(409)
})

test('a closed round keeps its history', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Gede', feePaid: true })
  await candidate({ roundId: round.id, name: 'Intan', tidakIkut: 'Tidak ada biaya' })
  await close(round.id)
  const list = await (await call(app, 'GET', `/api/graduation-rounds/${round.id}/candidates`, { cookie: await cookieFor(app) })).json()
  expect(list.map((c: { name: string; word: string; tidakIkutReason: string | null; round: unknown }) => [c.name, c.word, c.tidakIkutReason, c.round])).toEqual([
    ['Gede', 'sudah_diwisuda', null, { id: round.id, name: round.name }],
    ['Intan', 'menunggu', 'Tidak ada biaya', { id: round.id, name: round.name }],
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
  expect(rows.slice(1).map((r) => r.slice(1, 8))).toEqual([['Komang', 'FBS', 'D1', '081234567890', 'Lunas', 'Belum', 'Belum bayar']])
  const all = await readXlsx(await call(app, 'GET', `/api/graduation-rounds/${round.id}/export`, { cookie: await cookieFor(app) }))
  expect(all.slice(1).map((r) => [r[1], r[5], r[6], r[7]])).toEqual([['Komang', 'Lunas', 'Belum', 'Belum bayar'], ['Made', '4500000', 'Sudah', 'Biaya kuliah belum lunas']])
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
  const eka = await candidate({ roundId: round.id, name: 'Eka', feePaid: true })
  const fajar = await candidate({ roundId: round.id, name: 'Fajar', tidakIkut: 'Kerja di luar daerah' })
  const gita = await candidate({ roundId: round.id, name: 'Gita', feePaid: true, alumni: { alumniStatus: 'landbase', workplace: 'The Mulia Resort', alumniSince: '2027-01-05' } })
  const hadi = await makeStudent({ nim: '24FBS2001', jurusan: 'FBS', level: 'd1', name: 'Hadi', status: 'lulus' })
  await makeCandidate({ profileId: hadi.profileId, batal: 'Tidak akan ikut' })

  // Batal wisuda counts everyone out of wisuda, also Indra who already has a Status alumni and so does not change
  const indra = await makeStudent({ nim: '24FBS2002', jurusan: 'FBS', level: 'd1', name: 'Indra', status: 'lulus', alumniStatus: 'on_board', workplace: 'MSC Cruises', alumniSince: '2027-02-01' })
  await makeCandidate({ profileId: indra.profileId, batal: 'Sudah berlayar' })

  const preview = await call(app, 'GET', `/api/graduation-rounds/${round.id}/close-preview`, { cookie: await cookieFor(app) })
  expect(await preview.json()).toEqual({ terdaftar: 2, tidakIkut: 1, batal: 2, becomeAlumni: 3, keepAlumni: 1 })

  expect(await (await close(round.id)).json()).toEqual({ graduated: 2, carried: 1, alumni: 3 })
  const today = witaDate(new Date())
  for (const id of [eka.studentProfileId, fajar.studentProfileId, hadi.profileId]) expect(await alumniOf(id)).toEqual({ status: 'alumni', since: today, workplace: null })
  expect(await alumniOf(gita.studentProfileId)).toEqual({ status: 'landbase', since: '2027-01-05', workplace: 'The Mulia Resort' })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated'))).toHaveLength(3)
})

test('a later close leaves an earlier Status alumni alone', async () => {
  const first = await makeRound({ ...OPEN, name: 'Gelombang 1' })
  const skipper = await candidate({ roundId: first.id, name: 'Fajar', feePaid: true, tidakIkut: 'Sakit' })
  const out = await makeStudent({ nim: '24FBS2001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await makeCandidate({ profileId: out.profileId, batal: 'Tidak akan ikut' })
  await closeRound(first.id, { id: null, ip: null }, new Date('2027-07-20T02:00:00Z'))
  const second = await makeRound({ ...OPEN, name: 'Gelombang 2' })
  // Joined the next gelombang with the tick carried: Terdaftar
  await db.insert(wisudaEntries).values({ roundId: second.id, studentProfileId: skipper.studentProfileId, joinedAt: new Date() })
  expect(await closeRound(second.id, { id: null, ip: null }, new Date('2028-01-15T02:00:00Z'))).toEqual({ graduated: 1, carried: 0, alumni: 0 })
  expect((await alumniOf(skipper.studentProfileId)).since).toBe('2027-07-20')
  expect((await alumniOf(out.profileId)).since).toBe('2027-07-20')
})

test('closing reads kasir first', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, name: 'Ayu', feePaid: true, owes: 1_000 })
  const [s] = await db.select({ nim: students.nim }).from(students).where(eq(students.id, c.studentId))
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: s.nim, name: 'Ayu', totalFee: 20_000_000, paidAmount: 20_000_000 }]
  expect((await close(round.id)).status).toBe(200)
})

test('closing with kasir down decides on the copy', async () => {
  const round = await makeRound(OPEN)
  await candidate({ roundId: round.id, name: 'Ayu', feePaid: true, owes: 1_000 })
  fakeKasir.configured = true
  fakeKasir.down = true
  expect((await close(round.id)).status).toBe(409)
  expect(fakeKasir.calls).toBeGreaterThan(0)
})
