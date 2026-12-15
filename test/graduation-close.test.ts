import { expect, test } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { closeRound } from '../src/modules/graduation/attendance.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
// Closing needs a ceremony that has passed
const OPEN = { registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z' }
const ACTOR = { id: null, ip: null }
let nim = 1000
// feePaid on a lunas student is Terdaftar; tidakIkut is Tidak ikut with that reason
const candidate = async (opts: { roundId: string; name: string; feePaid?: boolean; tidakIkut?: string; owes?: number }) => {
  const s = await makeStudent({ nim: `24FBS${++nim}`, jurusan: 'FBS', level: 'd1', name: opts.name, totalFee: 20_000_000, outstandingBalance: opts.owes ?? 0 })
  return { ...(await makeCandidate({ profileId: s.profileId, roundId: opts.roundId, feePaid: opts.feePaid, tidakIkut: opts.tidakIkut, laporanOn: '2026-01-02' })), studentId: s.studentId, nim: `24FBS${nim}` }
}
const close = async (id: string, hadir: string[]) => call(app, 'POST', `/api/graduation-rounds/${id}/close`, { cookie: await cookieFor(app), json: { hadir } })
const wordOf = async (id: string) => defined((await db.select({ word: wisudaStatus.word }).from(wisudaStatus).where(eq(wisudaStatus.recordId, id)))[0]).word
const entryOf = async (profileId: string, roundId: string) =>
  (await db.select().from(wisudaEntries).where(and(eq(wisudaEntries.studentProfileId, profileId), eq(wisudaEntries.roundId, roundId))))[0]

test('a round cannot be closed before its ceremony, or without a ceremony date', async () => {
  const undated = await makeRound({ registrationClosesOn: '2026-01-05' })
  const ayu = await candidate({ roundId: undated.id, name: 'Ayu', feePaid: true })
  const res = await close(undated.id, [ayu.id])
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('CEREMONY_NOT_PASSED')
  await db.update(graduationRounds).set({ ceremonyAt: new Date('2027-06-12T01:00:00Z') }).where(eq(graduationRounds.id, undated.id))
  // The refusal names the ceremony day, so staff know when to come back
  await expect(closeRound(undated.id, { hadir: [ayu.id] }, ACTOR, new Date('2027-06-12T00:59:00Z'))).rejects
    .toMatchObject({ code: 'CEREMONY_NOT_PASSED', message: expect.stringContaining('12 Jun 2027') })
  expect(await wordOf(ayu.id)).toBe('terdaftar')
  expect(await closeRound(undated.id, { hadir: [ayu.id] }, ACTOR, new Date('2027-06-12T01:00:00Z'))).toMatchObject({ diwisuda: 1 })
})

test('closing moves everyone but the Hadir to waiting, keeping their fee tick, and the next round takes them in', async () => {
  const round = await makeRound(OPEN)
  const graduate = await candidate({ roundId: round.id, name: 'Eka', feePaid: true })
  const skipper = await candidate({ roundId: round.id, name: 'Fajar', feePaid: true, tidakIkut: 'Kerja di luar daerah' })
  const res = await close(round.id, [graduate.id])
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ diwisuda: 1, tidakHadir: 0, menunggu: 1, alumni: 2, alumniBatal: 0 })

  expect(await entryOf(graduate.studentProfileId, round.id)).toMatchObject({ outcome: 'hadir', tidakIkutReason: null })
  expect(await entryOf(skipper.studentProfileId, round.id)).toMatchObject({ outcome: 'tidak_ikut', tidakIkutReason: 'Kerja di luar daerah' })
  expect([await wordOf(graduate.id), await wordOf(skipper.id)]).toEqual(['sudah_diwisuda', 'menunggu'])
  expect(defined((await db.select().from(wisudaRecords).where(eq(wisudaRecords.id, skipper.id)))[0]).feePaidAt).not.toBeNull()
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'graduation.round_closed'))).toHaveLength(1)

  // The next round takes the carried student in, still paid: Terdaftar at once
  const next = await call(app, 'POST', '/api/graduation-rounds', { cookie: await cookieFor(app), json: { name: 'Gelombang 2 · 2027', registrationClosesOn: '2099-09-30', paymentInstructions: 'Bayar', ceremonyAt: null, location: null } })
  expect((await next.json()).counts).toMatchObject({ belum_bayar: 0, terdaftar: 1, tidak_ikut: 0 })
})

test('the attendance sheet answers 404 for an unknown round and 409 for a closed one', async () => {
  const sheet = async (id: string) => call(app, 'GET', `/api/graduation-rounds/${id}/attendance`, { cookie: await cookieFor(app) })
  expect((await sheet(crypto.randomUUID())).status).toBe(404)
  const round = await makeRound(OPEN)
  const eka = await candidate({ roundId: round.id, name: 'Eka', feePaid: true })
  expect((await close(round.id, [eka.id])).status).toBe(200)
  expect((await sheet(round.id)).status).toBe(409)
  expect((await close(crypto.randomUUID(), [])).status).toBe(404)
})

const alumniOf = async (profileId: string) => {
  const p = firstRow(await db.select().from(studentProfiles).where(eq(studentProfiles.id, profileId)))
  return { status: p.alumniStatus, since: p.alumniSince, workplace: p.workplace }
}

test('a later close leaves an earlier Status alumni alone', async () => {
  const first = await makeRound({ ...OPEN, name: 'Gelombang 1' })
  const skipper = await candidate({ roundId: first.id, name: 'Fajar', feePaid: true, tidakIkut: 'Sakit' })
  const out = await makeStudent({ nim: '24FBS2001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await makeCandidate({ profileId: out.profileId, batal: 'Tidak akan ikut' })
  await closeRound(first.id, { hadir: [] }, ACTOR, new Date('2027-07-20T02:00:00Z'))
  const second = await makeRound({ ...OPEN, name: 'Gelombang 2' })
  // Joined the next gelombang with the tick carried: Terdaftar
  await db.insert(wisudaEntries).values({ roundId: second.id, studentProfileId: skipper.studentProfileId, joinedAt: new Date() })
  expect(await closeRound(second.id, { hadir: [skipper.id] }, ACTOR, new Date('2028-01-15T02:00:00Z'))).toMatchObject({ diwisuda: 1, menunggu: 0, alumni: 0, alumniBatal: 0 })
  expect((await alumniOf(skipper.studentProfileId)).since).toBe('2027-07-20')
  expect((await alumniOf(out.profileId)).since).toBe('2027-07-20')
})

test('closing reads kasir first', async () => {
  const round = await makeRound(OPEN)
  const c = await candidate({ roundId: round.id, name: 'Ayu', feePaid: true, owes: 1_000 })
  const s = firstRow(await db.select({ nim: students.nim }).from(students).where(eq(students.id, c.studentId)))
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: s.nim, name: 'Ayu', totalFee: 20_000_000, paidAmount: 20_000_000 }]
  // Biaya kuliah belum lunas in the stored copy, lunas in kasir: Terdaftar, so Hadir
  expect(await (await close(round.id, [c.id])).json()).toMatchObject({ diwisuda: 1 })
})

test('closing from an outdated page is refused when who is Terdaftar changed since it loaded (SAK-43)', async () => {
  const round = await makeRound(OPEN)
  const ayu = await candidate({ roundId: round.id, name: 'Ayu', feePaid: true })
  const citra = await candidate({ roundId: round.id, name: 'Citra' })
  const dewi = await candidate({ roundId: round.id, name: 'Dewi', feePaid: true })
  // The page showed Ayu and Dewi as Terdaftar and Citra as Belum bayar. Since then Citra's fee was ticked and Dewi's
  // kasir now shows a sisa.
  await db.update(wisudaRecords).set({ feePaidAt: new Date() }).where(eq(wisudaRecords.id, citra.id))
  await db.update(students).set({ paidAmount: 19_250_000 }).where(eq(students.nim, dewi.nim))
  const cookie = await cookieFor(app)
  const stale = await call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie, json: { hadir: [ayu.id], terdaftar: [ayu.id, dewi.id] } })
  expect(stale.status).toBe(409)
  const err = (await stale.json()).error
  expect(err.code).toBe('KEHADIRAN_BERUBAH')
  expect(err.message).toContain(`Citra (${citra.nim})`)
  expect(err.message).toContain(`Dewi (${dewi.nim})`)
  // Nothing was recorded
  expect(defined((await db.select().from(graduationRounds).where(eq(graduationRounds.id, round.id)))[0]).closedAt).toBeNull()
  expect(await entryOf(citra.studentProfileId, round.id)).toMatchObject({ outcome: null })

  // From the page as it is now, in any order, it closes: Citra is Tidak hadir, Dewi waits as belum lunas
  const fresh = await call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie, json: { hadir: [ayu.id], terdaftar: [citra.id, ayu.id] } })
  expect(fresh.status).toBe(200)
  expect(await entryOf(citra.studentProfileId, round.id)).toMatchObject({ outcome: 'tidak_hadir' })
  expect(await entryOf(dewi.studentProfileId, round.id)).toMatchObject({ outcome: 'tidak_ikut' })
})
