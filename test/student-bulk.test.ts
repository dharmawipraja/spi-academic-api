import { eq } from 'drizzle-orm'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, loginAs, makeDosen, makePartner, makeStudent } from './helpers.ts'

const app = createApp()
let cookie: string

beforeEach(async () => {
  cookie = await cookieFor(app)
})

const post = (path: string, body: unknown, c = cookie) => call(app, 'POST', `/api/students/bulk-status${path}`, { cookie: c, json: body })
const statusOf = async (id: string) => (await db.select({ status: studentProfiles.status }).from(studentProfiles).where(eq(studentProfiles.id, id)))[0].status
const audits = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))

test('preview and apply agree for a filter', async () => {
  const d1 = { jurusan: 'FBS', level: 'd1' as const, intakeYear: 2026 }
  await makeStudent({ nim: '26FBS1001', ...d1 })
  await makeStudent({ nim: '26FBS1002', ...d1 })
  await makeStudent({ nim: '26FBS1003', ...d1 })
  await makeStudent({ nim: '26FBS1004', ...d1, status: 'cuti' })
  const old = await makeStudent({ nim: '25FBS2001', jurusan: 'FBS', level: 'd1', intakeYear: 2025 })
  const body = { target: { filter: { intakeYear: ['2026'], level: ['d1'] } }, status: 'keluar', reason: 'Angkatan dibubarkan' }

  const preview = await post('/preview', body)
  expect(preview.status).toBe(200)
  expect(await preview.json()).toEqual({ total: 4, byStatus: [{ status: 'in_house', count: 3 }, { status: 'cuti', count: 1 }], changing: 4 })

  const res = await post('', body)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 4, skipped: [] })
  expect(await statusOf(old.profileId)).toBe('in_house')
  const rows = await audits()
  expect(rows).toHaveLength(4)
  expect(rows.every((r) => r.entityType === 'student' && (r.after as { status: string }).status === 'keluar')).toBe(true)
  expect(rows.map((r) => (r.before as { status: string }).status).sort()).toEqual(['cuti', 'in_house', 'in_house', 'in_house'])
})

test('selected ids change only those students, and unchanged rows are not audited', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const c = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'keluar', reason: 'Pindah kampus' })
  expect(await res.json()).toEqual({ changed: 1, skipped: [] })
  expect(await statusOf(a.profileId)).toBe('keluar')
  expect(await statusOf(c.profileId)).toBe('in_house')
  const rows = await audits()
  expect(rows).toHaveLength(1)
  expect(rows[0].entityId).toBe(a.profileId)
  expect(rows[0].before).toEqual({ status: 'in_house' })
  expect(rows[0].after).toEqual({ status: 'keluar', statusSince: witaDate(new Date()), statusReason: 'Pindah kampus' })
})

test('a change that would give one person two current profiles changes nobody', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'in_house' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd2', status: 'keluar', userId: a.userId })
  const c = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const res = await post('', { target: { ids: [b.profileId, c.profileId] }, status: 'in_house' })
  expect(res.status).toBe(409)
  const err = (await res.json()).error
  expect(err.code).toBe('ANOTHER_PROFILE_ACTIVE')
  expect(err.details).toEqual({ nims: ['26FBS1002'] })
  expect(await statusOf(c.profileId)).toBe('keluar')
  expect(await audits()).toHaveLength(0)
})

test('two targeted profiles of one person cannot both become current', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd2', status: 'keluar', userId: a.userId })
  const res = await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'cuti', reason: 'Sakit' })
  expect(res.status).toBe(409)
  expect((await res.json()).error.details).toEqual({ nims: ['26FBS1001', '26FBS1002'] })
})

test('bad bodies and other roles', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  expect((await post('', { target: { ids: [] }, status: 'keluar' })).status).toBe(422)
  expect((await post('/preview', { target: { ids: [a.profileId, a.profileId] }, status: 'keluar' })).status).toBe(422)
  for (const status of ['lulus', 'alumni']) {
    expect((await post('', { target: { ids: [a.profileId] }, status })).status).toBe(422)
    expect((await post('/preview', { target: { ids: [a.profileId] }, status })).status).toBe(422)
  }
  const keu = await cookieFor(app, 'pimpinan')
  expect((await post('', { target: { ids: [a.profileId] }, status: 'keluar' }, keu)).status).toBe(403)
  expect((await post('/preview', { target: { ids: [a.profileId] }, status: 'keluar' }, keu)).status).toBe(403)
})

test('ids and filter together are rejected', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [s.profileId], filter: {} }, status: 'keluar' })
  expect(res.status).toBe(422)
  expect(await statusOf(s.profileId)).toBe('in_house')
})

test('Lulus students are skipped and named', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu' })
  const b = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Budi', status: 'lulus' })
  const body = { target: { ids: [a.profileId, b.profileId] }, status: 'cuti', reason: 'Sakit' }
  expect((await (await post('/preview', body)).json()).changing).toBe(1)
  expect(await (await post('', body)).json()).toEqual({ changed: 1, skipped: [{ nim: '25FBS1001', name: 'Budi' }] })
  expect(await statusOf(b.profileId)).toBe('lulus')
})

const rowOf = async (id: string) => (await db.select().from(studentProfiles).where(eq(studentProfiles.id, id)))[0]

test('Cuti and Keluar need a reason; it is kept with the day given, and dropped when the students come back', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const target = { ids: [a.profileId, b.profileId] }
  for (const status of ['cuti', 'keluar']) {
    expect((await post('', { target, status })).status).toBe(422)
    expect((await post('', { target, status, reason: '   ' })).status).toBe(422)
  }
  expect((await post('', { target, status: 'cuti', reason: 'Sakit', since: 'kemarin' })).status).toBe(422)
  expect(await statusOf(a.profileId)).toBe('in_house')

  expect((await post('', { target, status: 'cuti', reason: ' Sakit lama ', since: '2026-10-01' })).status).toBe(200)
  for (const s of [a, b]) expect(await rowOf(s.profileId)).toMatchObject({ status: 'cuti', statusReason: 'Sakit lama', statusSince: '2026-10-01' })
  // Back In house: today, and the reason goes even if one is sent
  expect((await post('', { target, status: 'in_house', reason: 'Sudah sembuh' })).status).toBe(200)
  for (const s of [a, b]) expect(await rowOf(s.profileId)).toMatchObject({ status: 'in_house', statusReason: null, statusSince: witaDate(new Date()) })
})

test('Training in bulk is only for students who already have a tempat OJT and a pembimbing', async () => {
  const dosen = await makeDosen()
  const hotel = await makePartner()
  const placed = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const half = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', ojtPartnerId: hotel.id })
  const none = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [placed.profileId, half.profileId, none.profileId] }, status: 'training' })
  expect(res.status).toBe(400)
  const err = (await res.json()).error
  expect(err.code).toBe('PLACEMENT_REQUIRED')
  expect(err.details).toEqual({ nims: ['26FBS1002', '26FBS1003'] })
  expect(await statusOf(placed.profileId)).toBe('cuti')
  expect(await audits()).toHaveLength(0)
  // A student coming back from Cuti with both in place returns to Training
  expect(await (await post('', { target: { ids: [placed.profileId] }, status: 'training' })).json()).toEqual({ changed: 1, skipped: [] })
  expect(await statusOf(placed.profileId)).toBe('training')
})

test('students set to Keluar in bulk are signed out', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const session = await loginAs(app, s)
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(200)
  await post('', { target: { ids: [s.profileId] }, status: 'keluar', reason: 'Mengundurkan diri' })
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
})

test('a person who continued to another program: their Lulus row is skipped and the current one changes', async () => {
  const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu', status: 'lulus' })
  const d2 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  const other = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const body = { target: { ids: [d1.profileId, d2.profileId, other.profileId] }, status: 'cuti', reason: 'Sakit' }
  expect(await (await post('', body)).json()).toEqual({ changed: 2, skipped: [{ nim: '25FBS1001', name: 'Ayu' }] })
  expect([await statusOf(d1.profileId), await statusOf(d2.profileId), await statusOf(other.profileId)]).toEqual(['lulus', 'cuti', 'cuti'])
  // The same through a filter that matches both rows of the person
  expect(await (await post('', { target: { filter: { search: '25FBS1001' } }, status: 'in_house' })).json()).toEqual({ changed: 1, skipped: [{ nim: '25FBS1001', name: 'Ayu' }] })
})

test('Training in bulk needs a pembimbing who is still an active dosen', async () => {
  const gone = await makeDosen({ name: 'Pak Pensiun' })
  const hotel = await makePartner()
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti', ojtPartnerId: hotel.id, supervisorId: gone.id })
  await db.update(users).set({ isActive: false }).where(eq(users.id, gone.id))
  const res = await post('', { target: { ids: [s.profileId] }, status: 'training' })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toMatchObject({ code: 'NOT_A_LECTURER', details: { nims: ['26FBS1001'] } })
  expect(await statusOf(s.profileId)).toBe('cuti')
})

// The Lulus record is in the selection but skipped, so it is still the person's record of that program
test('a Keluar record brought back next to its own Lulus record in the same selection is refused by name', async () => {
  const cookie = await cookieFor(app)
  const lulus = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-06-01' })
  const keluar = await makeStudent({ nim: '25FBS1002', jurusan: 'FBS', level: 'd1', status: 'keluar', statusSince: '2026-01-10', userId: lulus.userId })
  const res = await call(app, 'POST', '/api/students/bulk-status', { cookie, json: { target: { ids: [lulus.profileId, keluar.profileId] }, status: 'in_house' } })
  expect(res.status).toBe(400)
  expect((await res.json()).error).toMatchObject({ code: 'SAME_PROGRAM', details: { nims: ['25FBS1002'] } })
})
