import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import type { Role } from '../src/types.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

const post = async (json: unknown, role: Role = 'staf_akademik') => call(app, 'POST', '/api/students/alumni-status', { cookie: await cookieFor(app, role), json })
const one = async (id: string) => (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()
const lulus = (nim: string, name: string) => makeStudent({ nim, name, jurusan: 'FBS', level: 'd1', status: 'lulus' })

test('staff set Landbase with the workplace and the date, then back to Alumni when the contract ends', async () => {
  const s = await lulus('24FBS1001', 'Ayu')
  const target = { ids: [s.profileId] }
  expect(await (await post({ target, alumniStatus: 'landbase', workplace: ' The Mulia Resort ', since: '2026-01-05' })).json()).toEqual({ changed: 1, skipped: [] })
  expect((await one(s.profileId)).alumni).toEqual({ status: 'landbase', since: '2026-01-05', workplace: 'The Mulia Resort' })
  await post({ target, alumniStatus: 'alumni', workplace: null, since: '2026-02-01' })
  expect((await one(s.profileId)).alumni).toEqual({ status: 'alumni', since: '2026-02-01', workplace: null })
  // The earlier job stays in the audit log
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated')).orderBy(auditLogs.id)
  expect(defined(rows[1]).before).toEqual({ alumniStatus: 'landbase', workplace: 'The Mulia Resort', alumniSince: '2026-01-05' })
  // Sending the same again changes and audits nothing
  expect((await (await post({ target, alumniStatus: 'alumni', workplace: null, since: '2026-02-01' })).json()).changed).toBe(0)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated'))).toHaveLength(2)
})

test('only Lulus students change, by ids or by the whole filter; the rest are skipped and named', async () => {
  const a = await lulus('24FBS1001', 'Ayu')
  const b = await makeStudent({ nim: '26FBS1001', name: 'Budi', jurusan: 'FBS', level: 'd1' })
  const c = await makeStudent({ nim: '26FBS1002', name: 'Citra', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  const d = await makeStudent({ nim: '26FBS1003', name: 'Dewi', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const e = await makeStudent({ nim: '26FBS1004', name: 'Eka', jurusan: 'FBS', level: 'd1', status: 'training' })
  const body = { alumniStatus: 'on_board', workplace: 'Kapal Ocean Pearl', since: '2026-03-01' }
  // Each skip carries the id the screen sent, so "Pilih yang dilewati" can tick it again, and says what to do (spec §8)
  const skipped = [{ id: b.profileId, nim: '26FBS1001', name: 'Budi', reason: 'BUKAN_LULUS', message: 'Statusnya In house. Status alumni hanya untuk mahasiswa yang sudah Lulus.' }]
  expect(await (await post({ ...body, target: { ids: [a.profileId, b.profileId] } })).json()).toEqual({ changed: 1, skipped })
  expect((await one(b.profileId)).alumni).toBeNull()
  const whole = await (await post({ ...body, since: '2026-04-01', target: { filter: {} } })).json()
  expect(whole.changed).toBe(1)
  expect(whole.skipped.map((s: { id: string }) => s.id).sort()).toEqual([b, c, d, e].map((s) => s.profileId).sort())
  expect(whole.skipped.find((s: { id: string }) => s.id === d.profileId)).toMatchObject({ reason: 'BUKAN_LULUS', message: 'Statusnya Keluar. Status alumni hanya untuk mahasiswa yang sudah Lulus.' })
  for (const s of [b, c, d, e]) expect((await one(s.profileId)).alumni).toBeNull()
  expect(await (await post({ ...body, target: { filter: { search: 'tidak ada' } } })).json()).toEqual({ changed: 0, skipped: [] })
})

test('the workplace goes with Landbase and Onboard, and only Staf Akademik may set it', async () => {
  const s = await lulus('24FBS1001', 'Ayu')
  const target = { ids: [s.profileId] }
  const bad = [
    { target, alumniStatus: 'landbase', workplace: null, since: '2026-01-05' },
    { target, alumniStatus: 'on_board', workplace: '   ', since: '2026-01-05' },
    { target, alumniStatus: 'alumni', workplace: 'Hotel A', since: '2026-01-05' },
    { target, alumniStatus: 'landbase', workplace: 'x'.repeat(201), since: '2026-01-05' },
    { target, alumniStatus: 'landbase', workplace: 'Hotel A', since: 'besok' },
    { target, alumniStatus: 'pensiun', workplace: null, since: '2026-01-05' },
    { target, alumniStatus: 'alumni', workplace: null, since: null },
    { target, alumniStatus: null, workplace: null, since: '2026-01-05' },
    { target, alumniStatus: null, workplace: 'Hotel A', since: null },
  ]
  for (const json of bad) expect((await post(json)).status).toBe(422)
  expect((await post({ target, alumniStatus: 'alumni', workplace: null, since: '2026-01-05' }, 'pimpinan')).status).toBe(403)
  expect((await one(s.profileId)).alumni).toBeNull()
})

test('a Status alumni set by a wrong click can be taken away again, which frees Urungkan lulus', async () => {
  const s = await makeStudent({ nim: '24FBS1001', name: 'Ayu', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: (await makePartner('Hotel B')).id, supervisorId: (await makeDosen()).id })
  await makeCandidate({ profileId: s.profileId })
  const target = { ids: [s.profileId] }
  await post({ target, alumniStatus: 'landbase', workplace: 'Hotel A', since: '2026-01-05' })
  const cancel = async () => call(app, 'POST', '/api/magang/lulus/undo', { cookie: await cookieFor(app), json: { ids: [s.profileId] } })
  expect(await (await cancel()).json()).toMatchObject({ changed: 0, skipped: [{ reason: 'UNDO_ALUMNI' }] })

  const clear = { target, alumniStatus: null, workplace: null, since: null }
  expect(await (await post(clear)).json()).toEqual({ changed: 1, skipped: [] })
  expect((await one(s.profileId)).alumni).toBeNull()
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated')).orderBy(auditLogs.id).offset(1))
  expect([log.before, log.after]).toEqual([{ alumniStatus: 'landbase', workplace: 'Hotel A', alumniSince: '2026-01-05' }, { alumniStatus: null, workplace: null, alumniSince: null }])
  // Nothing left to take away
  expect((await (await post(clear)).json()).changed).toBe(0)
  expect((await post(clear, 'pimpinan')).status).toBe(403)
  expect((await (await cancel()).json()).changed).toBe(1)
})

test('once a student has been through a closed gelombang, the Status alumni stays', async () => {
  const round = await makeRound({ closed: true })
  const wisuda = await lulus('24FBS1001', 'Ayu')
  const skipped = await lulus('24FBS1002', 'Budi')
  const fresh = await lulus('24FBS1003', 'Citra')
  // Through the closed gelombang: diwisuda, and Tidak ikut with its reason
  await makeCandidate({ profileId: wisuda.profileId, roundId: round.id, outcome: 'hadir' })
  await makeCandidate({ profileId: skipped.profileId, roundId: round.id, outcome: 'tidak_ikut', tidakIkut: 'Kerja' })
  const ids = [wisuda.profileId, skipped.profileId, fresh.profileId]
  await post({ target: { ids }, alumniStatus: 'alumni', workplace: null, since: '2026-01-05' })
  const res = await post({ target: { ids }, alumniStatus: null, workplace: null, since: null })
  expect(res.status).toBe(409)
  const err = (await res.json()).error
  expect(err.code).toBe('ALUMNI_LOCKED')
  expect(err.details).toEqual({ nims: ['24FBS1001', '24FBS1002'] })
  // Nobody changed, not even the one who could have
  for (const id of ids) expect((await one(id)).alumni).not.toBeNull()
  // They can still move between Alumni, Landbase and Onboard
  expect((await (await post({ target: { ids }, alumniStatus: 'on_board', workplace: 'Kapal A', since: '2026-02-01' })).json()).changed).toBe(3)
})
