import { expect, test } from 'vitest'
import { desc, eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { cohortMemberships, studentProfiles } from '../src/modules/students/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, createUser, jurusanId, makeCohort, makeDosen, makePartner, makeStudent } from './helpers.ts'

const app = createApp()

const base = async (over: object = {}) => ({
  nim: '26FBS1001', name: 'Ayu Lestari', gender: 'p', intakeYear: 2026, level: 'd1', jurusanId: await jurusanId('FBS'), ...over,
})
const post = async (cookie: string, over: object = {}) => call(app, 'POST', '/api/students', { cookie, json: await base(over) })
const patch = (cookie: string, id: string, json: object) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json })

test('staff add a student with every field and no login is handed out', async () => {
  const res = await call(app, 'POST', '/api/students', { cookie: await cookieFor(app), json: {
    nim: ' 26fbs1001 ', name: 'Ayu Lestari', gender: 'p', intakeYear: 2026, level: 'd1',
    jurusanId: await jurusanId('FBS'), status: 'in_house', totalFee: 20000000, paidAmount: 15500000 } })
  expect(res.status).toBe(201)
  const s = await res.json()
  expect(s).toMatchObject({ nim: '26FBS1001', nik: null, gender: 'p', intakeYear: 2026, angkatan: null, level: 'd1', status: 'in_house', totalFee: 20000000, paidAmount: 15500000, outstandingBalance: 4500000, cohort: null })
  expect(s.balanceUpdatedBy).toMatchObject({ name: expect.any(String) })
  expect(s).not.toHaveProperty('temporaryPassword')
  const [u] = await db.select().from(users).where(eq(users.id, s.userId))
  expect(u).toMatchObject({ isActive: true, mustChangePassword: true })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.created'))
  expect(log.after).toMatchObject({ nim: '26FBS1001', gender: 'p', totalFee: 20000000, paidAmount: 15500000 })
})

test('Sudah dibayar is never more than Total bayar, and Sisa bayar is the difference', async () => {
  const cookie = await cookieFor(app)
  const over = await post(cookie, { totalFee: 4000000, paidAmount: 4500000 })
  expect(over.status).toBe(400)
  expect((await over.json()).error.code).toBe('PAID_OVER_TOTAL')
  expect((await post(cookie, { nim: '26FBS1002', paidAmount: 1 })).status).toBe(400)

  const s = await (await post(cookie, { totalFee: 20000000, paidAmount: 15500000 })).json()
  expect(s.outstandingBalance).toBe(4500000)
  expect((await patch(cookie, s.id, { totalFee: 15000000 })).status).toBe(400)
  expect((await patch(cookie, s.id, { paidAmount: 20000001 })).status).toBe(400)
  expect(await (await patch(cookie, s.id, { totalFee: 18000000, paidAmount: 18000000 })).json()).toMatchObject({ totalFee: 18000000, paidAmount: 18000000, outstandingBalance: 0 })
  // Sisa bayar can't be set: it isn't an input, and the database computes it
  expect(await (await patch(cookie, s.id, { outstandingBalance: 5 })).json()).toMatchObject({ outstandingBalance: 0 })
  await expect(db.update(studentProfiles).set({ paidAmount: 18000001 }).where(eq(studentProfiles.id, s.id)))
    .rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_paid_within_total' } })
})

test('Total bayar can be left empty: belum diisi, never lunas', async () => {
  const cookie = await cookieFor(app)
  const blank = await (await post(cookie)).json()
  expect(blank).toMatchObject({ totalFee: null, paidAmount: null, outstandingBalance: null })
  const paidOnly = await post(cookie, { nim: '26FBS1002', paidAmount: 1 })
  expect(paidOnly.status).toBe(400)
  expect((await paidOnly.json()).error.code).toBe('TOTAL_FEE_MISSING')
  // A typed 0 is a real amount: a full scholarship, so lunas
  expect(await (await post(cookie, { nim: '26FBS1003', totalFee: 0 })).json()).toMatchObject({ totalFee: 0, paidAmount: 0, outstandingBalance: 0 })

  const s = await (await post(cookie, { nim: '26FBS1004', totalFee: 20000000, paidAmount: 15500000 })).json()
  expect(await (await patch(cookie, s.id, { totalFee: null })).json()).toMatchObject({ totalFee: null, paidAmount: null, outstandingBalance: null })
  expect((await patch(cookie, s.id, { paidAmount: 5 })).status).toBe(400)
  await expect(db.update(studentProfiles).set({ paidAmount: 5 }).where(eq(studentProfiles.id, blank.id)))
    .rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_paid_needs_total' } })
})

test('Staf Keuangan sees the students and changes only the two amounts', async () => {
  const cookie = await cookieFor(app, 'staf_keuangan')
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', name: 'Ayu', totalFee: 20000000, outstandingBalance: 4500000 })
  expect((await db.select().from(studentProfiles))[0]).toMatchObject({ totalFee: 20000000, paidAmount: 15500000 })
  const list = await call(app, 'GET', '/api/students', { cookie })
  expect(list.status).toBe(200)
  expect((await list.json()).items).toHaveLength(1)

  const paid = await call(app, 'PATCH', `/api/students/${s.profileId}/payment`, { cookie, json: { totalFee: 18000000, paidAmount: 18000000, name: 'Diganti' } })
  expect(paid.status).toBe(200)
  expect(await paid.json()).toMatchObject({ name: 'Ayu', totalFee: 18000000, paidAmount: 18000000, outstandingBalance: 0, balanceUpdatedBy: { name: expect.any(String) } })
  const over = await call(app, 'PATCH', `/api/students/${s.profileId}/payment`, { cookie, json: { paidAmount: 18000001 } })
  expect((await over.json()).error.code).toBe('PAID_OVER_TOTAL')

  expect((await patch(cookie, s.profileId, { totalFee: 1 })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/export', { cookie })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/import-template', { cookie })).status).toBe(403)
  expect((await call(app, 'POST', '/api/students/bulk-status/preview', { cookie, json: { target: { ids: [s.profileId] }, status: 'keluar' } })).status).toBe(403)
})

test('Staf Akademik may change the amounts through the payment route too; others may not', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 20000000 })
  const pay = async (role: 'staf_akademik' | 'admin_sistem' | 'pimpinan') =>
    (await call(app, 'PATCH', `/api/students/${s.profileId}/payment`, { cookie: await cookieFor(app, role), json: { paidAmount: 100 } })).status
  expect(await pay('staf_akademik')).toBe(200)
  expect(await pay('admin_sistem')).toBe(403)
  expect(await pay('pimpinan')).toBe(403)
  expect((await call(app, 'GET', '/api/students', { cookie: await cookieFor(app, 'admin_sistem') })).status).toBe(403)
})

test('NIM is required and never generated', async () => {
  const { nim: _nim, ...noNim } = await base()
  const res = await call(app, 'POST', '/api/students', { cookie: await cookieFor(app), json: noNim })
  expect(res.status).toBe(422)
})

test('a NIM or email already in use answers 409', async () => {
  const cookie = await cookieFor(app)
  expect((await post(cookie, { email: 'ayu@mail.test' })).status).toBe(201)
  expect((await (await post(cookie, { name: 'Lain' })).json()).error.code).toBe('NIM_TAKEN')
  expect((await (await post(cookie, { nim: '26FBS1002', email: 'AYU@mail.test' })).json()).error.code).toBe('EMAIL_TAKEN')
})

test('an unknown jurusan or kelas answers 404', async () => {
  const cookie = await cookieFor(app)
  const none = '00000000-0000-4000-8000-000000000000'
  expect((await (await post(cookie, { jurusanId: none })).json()).error.code).toBe('JURUSAN_NOT_FOUND')
  expect((await (await post(cookie, { cohortId: none })).json()).error.code).toBe('COHORT_NOT_FOUND')
  expect((await patch(cookie, none, { name: 'X' })).status).toBe(404)
})

test('a kelas must match jurusan, program and tahun masuk', async () => {
  const cookie = await cookieFor(app)
  const d2 = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A' })
  const wrong = await post(cookie, { level: 'd1', cohortId: d2.id })
  expect(wrong.status).toBe(400)
  expect((await wrong.json()).error.code).toBe('COHORT_MISMATCH')
  const ok = await post(cookie, { level: 'd2', cohortId: d2.id })
  expect(ok.status).toBe(201)
  const s = await ok.json()
  expect(s.cohort.name).toBe('FBS D2 2026 A')
  const moved = await patch(cookie, s.id, { intakeYear: 2025 })
  expect(moved.status).toBe(400)
  expect((await moved.json()).error.code).toBe('COHORT_MISMATCH')
  const freed = await patch(cookie, s.id, { intakeYear: 2025, cohortId: null })
  expect(freed.status).toBe(200)
  expect((await freed.json()).cohort).toBeNull()
  const history = await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, s.id))
  expect(history.map((m) => m.endedAt === null)).toEqual([false])
})

test('moving a student keeps the old membership', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ label: 'A' })
  const b = await makeCohort({ label: 'B' })
  const s = await (await post(cookie, { level: 'd2', cohortId: a.id })).json()
  expect((await (await patch(cookie, s.id, { cohortId: b.id })).json()).cohort.name).toBe('FBS D2 2026 B')
  const history = await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, s.id))
  expect(history.map((m) => [m.cohortId, m.endedAt === null])).toEqual(expect.arrayContaining([[a.id, false], [b.id, true]]))
})

test('changing either amount stamps who and when; other edits do not', async () => {
  const cookie = await cookieFor(app)
  const s = await (await post(cookie, { totalFee: 20000000, paidAmount: 15500000 })).json()
  const renamed = await (await patch(cookie, s.id, { name: 'Ayu Baru' })).json()
  expect(renamed.name).toBe('Ayu Baru')
  expect(renamed.balanceUpdatedAt).toBe(s.balanceUpdatedAt)
  await new Promise((r) => setTimeout(r, 15))
  const discounted = await (await patch(cookie, s.id, { totalFee: 18000000 })).json()
  expect(new Date(discounted.balanceUpdatedAt).getTime()).toBeGreaterThan(new Date(s.balanceUpdatedAt).getTime())
  await new Promise((r) => setTimeout(r, 15))
  const paid = await (await patch(cookie, s.id, { paidAmount: 18000000 })).json()
  expect(paid.outstandingBalance).toBe(0)
  expect(new Date(paid.balanceUpdatedAt).getTime()).toBeGreaterThan(new Date(discounted.balanceUpdatedAt).getTime())
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated')).orderBy(desc(auditLogs.id))
  expect(log.before).toEqual({ paidAmount: 15500000 })
  expect(log.after).toEqual({ paidAmount: 18000000 })
})

test('a user can be in house, training or on leave under one NIM only', async () => {
  const cookie = await cookieFor(app)
  const first = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  const older = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', userId: first.userId, status: 'keluar' })
  const res = await patch(cookie, older.profileId, { status: 'training' })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('ANOTHER_PROFILE_ACTIVE')
})

test('a user has at most one current profile, enforced by the database', async () => {
  const first = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await expect(makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', userId: first.userId, status: 'cuti' })).rejects.toMatchObject({ cause: { constraint_name: expect.stringMatching(/^student_profiles_one_(current|studying)$/) } })
  await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', userId: first.userId, status: 'keluar' })
})

test.each(['staf_keuangan', 'admin_sistem'] as const)('%s cannot create or edit', async (role) => {
  const cookie = await cookieFor(app, role)
  expect((await post(cookie)).status).toBe(403)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  expect((await patch(cookie, s.profileId, { name: 'X' })).status).toBe(403)
})

test('a cohort that still has a student cannot be deleted', async () => {
  const { id: cohortId } = await makeCohort()
  await makeStudent({ cohortId, nim: '26FBS2001' })
  const res = await call(app, 'DELETE', `/api/cohorts/${cohortId}`, { cookie: await cookieFor(app) })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('COHORT_IN_USE')
})

test.each([
  { field: 'NIM', json: { nim: '26FBS2005' }, code: 'NIM_TAKEN' },
  { field: 'email', json: { email: 'ayu@mail.test' }, code: 'EMAIL_TAKEN' },
])('a $field taken while the student is being created answers $code, not 500', async ({ json, code }) => {
  const cookie = await cookieFor(app)
  let res!: Promise<Response>
  await db.transaction(async (tx) => {
    const [u] = await tx.insert(users).values({ name: 'Lain', email: 'ayu@mail.test', passwordHash: 'x' }).returning({ id: users.id })
    await tx.insert(studentProfiles).values({ userId: u.id, nim: '26FBS2005', jurusanId: await jurusanId('FBS'), level: 'd2', gender: 'l', intakeYear: 2026 })
    res = post(cookie, { nim: '26FBS9999', ...json })
    // Commit once the request waits on this transaction, so its pre-check has already passed
    while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
  })
  expect((await (await res).json()).error.code).toBe(code)
})

test('Staf Akademik fills in NIK and angkatan, changes them and clears them', async () => {
  const cookie = await cookieFor(app)
  const s = await (await post(cookie, { nik: ' 5171014501070001 ', angkatan: 25 })).json()
  expect(s).toMatchObject({ nik: '5171014501070001', angkatan: 25, intakeYear: 2026 })
  expect(await (await patch(cookie, s.id, { angkatan: 24 })).json()).toMatchObject({ nik: '5171014501070001', angkatan: 24 })
  expect(await (await patch(cookie, s.id, { nik: null, angkatan: null })).json()).toMatchObject({ nik: null, angkatan: null })
  for (const bad of [{ nik: '517101450107' }, { nik: '51710145010700AB' }, { angkatan: 0 }, { angkatan: 2025 }, { angkatan: 24.5 }]) {
    expect((await patch(cookie, s.id, bad)).status).toBe(422)
    expect((await post(cookie, { nim: '26FBS1002', ...bad })).status).toBe(422)
  }
  // Staf Keuangan's route drops everything but the two amounts
  const keuangan = await cookieFor(app, 'staf_keuangan')
  await call(app, 'PATCH', `/api/students/${s.id}/payment`, { cookie: keuangan, json: { nik: '5171014501070001', angkatan: 30, totalFee: 100 } })
  expect(await (await patch(cookie, s.id, {})).json()).toMatchObject({ nik: null, angkatan: null, totalFee: 100 })
})

test('a NIM must be letters, digits, dots, slashes or hyphens, 3 to 20 long', async () => {
  const cookie = await cookieFor(app)
  for (const nim of ['26FBS 2001', 'a@b', 'AB', 'A'.repeat(21)]) expect((await post(cookie, { nim })).status).toBe(422)
  expect((await (await post(cookie, { nim: ' 2024.fbs/001 ' })).json()).nim).toBe('2024.FBS/001')
  await expect(makeStudent({ nim: '26FBS 2002', jurusan: 'FBS', level: 'd1' })).rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_nim_format' } })
})

test('a student keeps a tempat OJT and an active dosen as pembimbing, and both can be cleared', async () => {
  const cookie = await cookieFor(app)
  const dosen = await makeDosen({ name: 'I Made Sudarma' })
  const mulia = await makePartner('Hotel Mulia Bali')
  const res = await post(cookie, { ojtPartnerId: mulia.id, supervisorId: dosen.id })
  expect(res.status).toBe(201)
  const s = await res.json()
  expect(s).toMatchObject({ ojtPartner: { id: mulia.id, name: 'Hotel Mulia Bali' }, supervisor: { id: dosen.id, name: 'I Made Sudarma' } })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.created'))
  expect(log.after).toMatchObject({ ojtPartnerId: mulia.id, supervisorId: dosen.id })
  // The tempat OJT is picked from the partners: an unknown one is refused, on a new student and on an edit
  const unknown = '0b7e5f7e-2f6a-4c2b-9a51-3c1f0f6a9d10'
  for (const res of [await post(cookie, { nim: '26FBS1002', ojtPartnerId: unknown }), await patch(cookie, s.id, { ojtPartnerId: unknown })]) {
    expect([res.status, (await res.json()).error.code]).toEqual([404, 'PARTNER_NOT_FOUND'])
  }
  expect((await patch(cookie, s.id, { ojtPartnerId: 'Hotel Mulia Bali' })).status).toBe(422)
  expect(await (await patch(cookie, s.id, { ojtPartnerId: null, supervisorId: null })).json()).toMatchObject({ ojtPartner: null, supervisor: null })
})

test('only an active dosen can be a pembimbing', async () => {
  const cookie = await cookieFor(app)
  const staff = await createUser({ roles: ['staf_akademik'] })
  const gone = await makeDosen({ isActive: false })
  for (const supervisorId of [staff.id, gone.id, crypto.randomUUID()]) {
    const res = await post(cookie, { supervisorId })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('NOT_A_LECTURER')
  }
  const s = await (await post(cookie)).json()
  expect((await (await patch(cookie, s.id, { supervisorId: staff.id })).json()).error.code).toBe('NOT_A_LECTURER')
})

test('a status carries the day it began: today for a new student, the day of each change after', async () => {
  const today = witaDate(new Date())
  const cookie = await cookieFor(app)
  const created = await (await post(cookie, { nim: '26FBS1001' })).json()
  expect(created.statusSince).toBe(today)
  const id = created.id
  await db.update(studentProfiles).set({ statusSince: '2026-02-02' }).where(eq(studentProfiles.id, id))
  expect((await (await patch(cookie, id, { name: 'Ayu L' })).json()).statusSince).toBe('2026-02-02') // other edits keep it
  expect((await (await patch(cookie, id, { status: 'in_house' })).json()).statusSince).toBe('2026-02-02') // the same status keeps it
  expect((await (await patch(cookie, id, { status: 'cuti' })).json()).statusSince).toBe(today)
  expect((await (await call(app, 'GET', `/api/students/${id}`, { cookie })).json()).status).toBe('cuti')
})

test('Lulus is never set or changed by hand', async () => {
  const cookie = await cookieFor(app)
  expect((await post(cookie, { nim: '26FBS1001', status: 'lulus' })).status).toBe(422)
  expect((await post(cookie, { nim: '26FBS1002', status: 'alumni' })).status).toBe(422)
  const s = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  const res = await patch(cookie, s.profileId, { status: 'training' })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('STATUS_LOCKED')
  expect((await patch(cookie, s.profileId, { name: 'Nama Baru' })).status).toBe(200) // everything else still edits
})
