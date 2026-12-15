// A status begins on the day staff record it or earlier, never later: a future Sejak would make the student Cuti or
// Training today (the owner on 2026-11-14 chose refusing it over scheduling the change). Every way in checks it.
import { and, eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { STUDENT_COLUMNS } from '../src/modules/students/service.ts'
import { call, cookieFor, makeDosen, makePartner, makeStudent, profileOf, sheetFile, upload } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const today = witaDate(new Date())
const tomorrow = witaDate(new Date(Date.now() + 86_400_000))
const statusOf = async (profileId: string) => defined(await profileOf(profileId), 'profile')

test('the student form and the bulk dialog refuse a Sejak after today, and take today or earlier', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const form = await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: tomorrow } })
  expect(form.status).toBe(422)
  const bulk = await call(app, 'POST', '/api/students/bulk-status', { cookie, json: { target: { ids: [s.profileId] }, status: 'cuti', reason: 'Sakit', since: tomorrow } })
  expect(bulk.status).toBe(422)
  expect((await statusOf(s.profileId)).status).toBe('in_house')
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: today } })).status).toBe(200)
})

test('Mulai magang takes the day it started, today by default, never a later one', async () => {
  const cookie = await cookieFor(app)
  const partner = await makePartner()
  const dosen = await makeDosen()
  const a = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const b = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  const start = (id: string, since?: string) => call(app, 'POST', '/api/magang/start', { cookie, json: { target: { ids: [id] }, ojtPartnerId: partner.id, supervisorId: dosen.id, ...(since ? { since } : {}) } })
  expect((await start(a.profileId, tomorrow)).status).toBe(422)
  expect((await start(a.profileId, '2026-08-03')).status).toBe(200)
  expect(await statusOf(a.profileId)).toMatchObject({ status: 'training', statusSince: '2026-08-03' })
  expect((await start(b.profileId)).status).toBe(200)
  expect((await statusOf(b.profileId)).statusSince).toBe(today)
})

test('the import refuses a Sejak after today, and its check names the students it would add', async () => {
  const cookie = await cookieFor(app)
  const header = STUDENT_COLUMNS.map((c) => c.header)
  const row = (v: Record<string, string | number>) => header.map((h) => v[h] ?? '')
  const file = async (since: string) => sheetFile([header,
    row({ NIM: '26FBS1001', Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Angkatan: 26, Program: 'D1', Jurusan: 'FBS', 'Status perkuliahan': 'Cuti', Alasan: 'Sakit', Sejak: since, 'No HP': '081234567890', 'Tempat lahir': 'Denpasar', 'Tanggal lahir': '2005-07-16' }),
    row({ NIM: '26FBS1002', Nama: 'Budi', Gender: 'L', 'Tahun masuk': 2026, Angkatan: 26, Program: 'D1', Jurusan: 'FBS', 'Status perkuliahan': 'In house', 'No HP': '081234567890', 'Tempat lahir': 'Denpasar', 'Tanggal lahir': '2005-07-16' })])
  const future = await upload(app, '/api/students/import?dryRun=1', { cookie, file: await file(tomorrow) })
  expect(future.status).toBe(422)
  expect((await future.json()).error.details.errors).toEqual([{ row: 2, column: 'Sejak', message: expect.stringContaining('hari ini') }])
  const check = await upload(app, '/api/students/import?dryRun=1', { cookie, file: await file(today) })
  expect(await check.json()).toMatchObject({ imported: 2, preview: ['26FBS1001 · Ayu', '26FBS1002 · Budi'] })
  expect(await db.select().from(studentProfiles)).toHaveLength(0)
})

// A year before 2000 is a typo (0202 for 2026); year 0 is one Postgres can't even store
test('a Sejak before 2000 is refused as bad input, never a server error', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  for (const since of ['0000-01-01', '0202-08-01', '1999-12-31']) {
    expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: since } })).status, since).toBe(422)
  }
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { status: 'cuti', statusReason: 'Sakit', statusSince: '2000-01-01' } })).status).toBe(200)
})

// Any other date Postgres can't store is the client's mistake too
test('a date Postgres cannot store answers 422, not 500', async () => {
  const cookie = await cookieFor(app)
  const res = await call(app, 'POST', '/api/partners', { cookie, json: { name: 'Hotel Nol', type: 'hotel', startDate: '0000-01-01', endDate: '2027-01-01' } })
  expect(res.status).toBe(422)
})

// The owner (2026-11-14): Status alumni starts on the day it is recorded or earlier, like the study status
test('the alumni Sejak refuses a day after today, or before 2000', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-01' })
  const alumni = (since: string) => call(app, 'POST', '/api/students/alumni-status', { cookie, json: { target: { ids: [s.profileId] }, alumniStatus: 'landbase', workplace: 'Hotel X', since } })
  expect((await alumni(tomorrow)).status).toBe(422)
  expect((await alumni('1999-12-31')).status).toBe(422)
  expect((await statusOf(s.profileId)).alumniStatus).toBeNull()
  expect((await alumni(today)).status).toBe(200)
})

test('Mulai magang keeps the day it started in the audit row, next to the status', async () => {
  const cookie = await cookieFor(app)
  const partner = await makePartner()
  const dosen = await makeDosen()
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-07-01' })
  await call(app, 'POST', '/api/magang/start', { cookie, json: { target: { ids: [s.profileId] }, ojtPartnerId: partner.id, supervisorId: dosen.id, since: '2026-08-03' } })
  const row = firstRow(await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, s.profileId), eq(auditLogs.action, 'magang.started'))))
  expect(row.before).toMatchObject({ status: 'in_house', statusSince: '2026-07-01' })
  expect(row.after).toMatchObject({ status: 'training', statusSince: '2026-08-03' })
})
