import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import type { Role } from '../src/types.ts'
import { call, cookieFor, makeStudent } from './helpers.ts'

const app = createApp()

const post = async (json: unknown, role: Role = 'staf_akademik') => call(app, 'POST', '/api/students/alumni-status', { cookie: await cookieFor(app, role), json })
const one = async (id: string) => (await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app) })).json()
const lulus = (nim: string, name: string) => makeStudent({ nim, name, jurusan: 'FBS', level: 'd1', status: 'lulus' })

test('staff set Landbase with the workplace and the date, then back to Alumni when the contract ends', async () => {
  const s = await lulus('24FBS1001', 'Ayu')
  const target = { ids: [s.profileId] }
  expect(await (await post({ target, alumniStatus: 'landbase', workplace: ' The Mulia Resort ', since: '2027-01-05' })).json()).toEqual({ changed: 1, skipped: [] })
  expect((await one(s.profileId)).alumni).toEqual({ status: 'landbase', since: '2027-01-05', workplace: 'The Mulia Resort' })
  await post({ target, alumniStatus: 'alumni', workplace: null, since: '2028-02-01' })
  expect((await one(s.profileId)).alumni).toEqual({ status: 'alumni', since: '2028-02-01', workplace: null })
  // The earlier job stays in the audit log
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated')).orderBy(auditLogs.id)
  expect(rows[1].before).toEqual({ alumniStatus: 'landbase', workplace: 'The Mulia Resort', alumniSince: '2027-01-05' })
  // Sending the same again changes and audits nothing
  expect((await (await post({ target, alumniStatus: 'alumni', workplace: null, since: '2028-02-01' })).json()).changed).toBe(0)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.alumni_updated'))).toHaveLength(2)
})

test('only Lulus students change, by ids or by the whole filter; the rest are skipped and named', async () => {
  const a = await lulus('24FBS1001', 'Ayu')
  const b = await makeStudent({ nim: '26FBS1001', name: 'Budi', jurusan: 'FBS', level: 'd1' })
  const c = await makeStudent({ nim: '26FBS1002', name: 'Citra', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  const d = await makeStudent({ nim: '26FBS1003', name: 'Dewi', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  const e = await makeStudent({ nim: '26FBS1004', name: 'Eka', jurusan: 'FBS', level: 'd1', status: 'training' })
  const body = { alumniStatus: 'on_board', workplace: 'Kapal Ocean Pearl', since: '2027-03-01' }
  const skipped = [{ nim: '26FBS1001', name: 'Budi' }]
  expect(await (await post({ ...body, target: { ids: [a.profileId, b.profileId] } })).json()).toEqual({ changed: 1, skipped })
  expect((await one(b.profileId)).alumni).toBeNull()
  const whole = await (await post({ ...body, since: '2027-04-01', target: { filter: {} } })).json()
  expect(whole.changed).toBe(1)
  expect(whole.skipped.map((s: { nim: string }) => s.nim).sort()).toEqual(['26FBS1001', '26FBS1002', '26FBS1003', '26FBS1004'])
  for (const s of [b, c, d, e]) expect((await one(s.profileId)).alumni).toBeNull()
  expect(await (await post({ ...body, target: { filter: { search: 'tidak ada' } } })).json()).toEqual({ changed: 0, skipped: [] })
})

test('the workplace goes with Landbase and Onboard, and only Staf Akademik may set it', async () => {
  const s = await lulus('24FBS1001', 'Ayu')
  const target = { ids: [s.profileId] }
  const bad = [
    { target, alumniStatus: 'landbase', workplace: null, since: '2027-01-05' },
    { target, alumniStatus: 'on_board', workplace: '   ', since: '2027-01-05' },
    { target, alumniStatus: 'alumni', workplace: 'Hotel A', since: '2027-01-05' },
    { target, alumniStatus: 'landbase', workplace: 'x'.repeat(201), since: '2027-01-05' },
    { target, alumniStatus: 'landbase', workplace: 'Hotel A', since: 'besok' },
    { target, alumniStatus: 'pensiun', workplace: null, since: '2027-01-05' },
  ]
  for (const json of bad) expect((await post(json)).status).toBe(422)
  expect((await post({ target, alumniStatus: 'alumni', workplace: null, since: '2027-01-05' }, 'staf_keuangan')).status).toBe(403)
  expect((await one(s.profileId)).alumni).toBeNull()
})
