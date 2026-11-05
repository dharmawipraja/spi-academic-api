import { eq } from 'drizzle-orm'
import { beforeEach, expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeStudent } from './helpers.ts'

const app = createApp()
let cookie: string

beforeEach(async () => {
  cookie = await cookieFor(app)
})

const post = (path: string, body: unknown, c = cookie) => call(app, 'POST', `/api/students/bulk-status${path}`, { cookie: c, json: body })
const statusOf = async (id: string) => (await db.select({ status: studentProfiles.status }).from(studentProfiles).where(eq(studentProfiles.id, id)))[0].status
const audits = () => db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))

test('preview and apply agree for a filter', async () => {
  const d1 = { jurusan: 'FBS', level: 'd1' as const, intakeYear: 2026, intakeTerm: 'genap' as const }
  await makeStudent({ nim: '26FBS1001', ...d1 })
  await makeStudent({ nim: '26FBS1002', ...d1 })
  await makeStudent({ nim: '26FBS1003', ...d1 })
  await makeStudent({ nim: '26FBS1004', ...d1, status: 'cuti' })
  const old = await makeStudent({ nim: '25FBS2001', jurusan: 'FBS', level: 'd1', intakeYear: 2025, intakeTerm: 'ganjil' })
  const body = { target: { filter: { angkatan: ['2026-genap'], level: ['d1'] } }, status: 'training' }

  const preview = await post('/preview', body)
  expect(preview.status).toBe(200)
  expect(await preview.json()).toEqual({ total: 4, byStatus: [{ status: 'in_house', count: 3 }, { status: 'cuti', count: 1 }], changing: 4 })

  const res = await post('', body)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ changed: 4 })
  expect(await statusOf(old.profileId)).toBe('in_house')
  const rows = await audits()
  expect(rows).toHaveLength(4)
  expect(rows.every((r) => r.entityType === 'student' && (r.after as { status: string }).status === 'training')).toBe(true)
  expect(rows.map((r) => (r.before as { status: string }).status).sort()).toEqual(['cuti', 'in_house', 'in_house', 'in_house'])
})

test('selected ids change only those students, and unchanged rows are not audited', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', status: 'alumni' })
  const c = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'alumni' })
  expect(await res.json()).toEqual({ changed: 1 })
  expect(await statusOf(a.profileId)).toBe('alumni')
  expect(await statusOf(c.profileId)).toBe('in_house')
  const rows = await audits()
  expect(rows).toHaveLength(1)
  expect(rows[0].entityId).toBe(a.profileId)
  expect(rows[0].before).toEqual({ status: 'in_house' })
  expect(rows[0].after).toEqual({ status: 'alumni' })
})

test('a change that would give one person two current profiles changes nobody', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'in_house' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd2', status: 'alumni', userId: a.userId })
  const c = await makeStudent({ nim: '26FBS1003', jurusan: 'FBS', level: 'd1', status: 'alumni' })
  const res = await post('', { target: { ids: [b.profileId, c.profileId] }, status: 'training' })
  expect(res.status).toBe(409)
  const err = (await res.json()).error
  expect(err.code).toBe('ANOTHER_PROFILE_ACTIVE')
  expect(err.details).toEqual({ nims: ['26FBS1002'] })
  expect(await statusOf(c.profileId)).toBe('alumni')
  expect(await audits()).toHaveLength(0)
})

test('two targeted profiles of one person cannot both become current', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'alumni' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd2', status: 'alumni', userId: a.userId })
  const res = await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'cuti' })
  expect(res.status).toBe(409)
  expect((await res.json()).error.details).toEqual({ nims: ['26FBS1001', '26FBS1002'] })
  // a non-current status needs no check
  expect((await post('', { target: { ids: [a.profileId, b.profileId] }, status: 'keluar' })).status).toBe(200)
})

test('bad bodies and other roles', async () => {
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  expect((await post('', { target: { ids: [] }, status: 'alumni' })).status).toBe(422)
  expect((await post('/preview', { target: { ids: [a.profileId, a.profileId] }, status: 'alumni' })).status).toBe(422)
  const keu = await cookieFor(app, 'staf_keuangan')
  expect((await post('', { target: { ids: [a.profileId] }, status: 'alumni' }, keu)).status).toBe(403)
  expect((await post('/preview', { target: { ids: [a.profileId] }, status: 'alumni' }, keu)).status).toBe(403)
})

test('ids and filter together are rejected', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const res = await post('', { target: { ids: [s.profileId], filter: {} }, status: 'alumni' })
  expect(res.status).toBe(422)
  expect(await statusOf(s.profileId)).toBe('in_house')
})
