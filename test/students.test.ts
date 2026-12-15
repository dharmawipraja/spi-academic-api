import { expect, test } from 'vitest'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { cohortMemberships, priorCourseGrades, statusPeriods, studentProfiles, students } from '../src/modules/students/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import type { Level } from '../src/types.ts'
import { syncKasir } from '../src/modules/kasir/service.ts'
import { call, cookieFor, createUser, jurusanId, kelasFor, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, profileOf, setStatus } from './helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

// Kelas, Angkatan and No HP are required, so every body carries them; the kelas is the one that fits, unless one is given
const base = async (over: Record<string, unknown> = {}) => {
  const b = { nim: '26FBS1001', name: 'Ayu Lestari', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: await jurusanId('FBS'), phone: '081234567890', ...over }
  return 'cohortId' in over ? b : { ...b, cohortId: await kelasFor(b as { jurusanId: string; level: Level; intakeYear: number }) }
}
const post = async (cookie: string, over: Record<string, unknown> = {}) => call(app, 'POST', '/api/students', { cookie, json: await base(over) })
const patch = (cookie: string, id: string, json: object) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json })

test('staff add a student with every field and no login is handed out', async () => {
  const res = await call(app, 'POST', '/api/students', { cookie: await cookieFor(app), json: {
    nim: ' 26fbs1001 ', name: 'Ayu Lestari', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1',
    jurusanId: await jurusanId('FBS'), status: 'in_house', phone: '0812 3456 7890',
    cohortId: (await makeCohort({ level: 'd1' })).id } })
  expect(res.status).toBe(201)
  const s = await res.json()
  expect(s).toMatchObject({ nim: '26FBS1001', nik: null, gender: 'p', intakeYear: 2026, angkatan: 26, level: 'd1', status: 'in_house', phone: '081234567890', cohort: { name: 'FBS1-26A' } })
  expect(s).not.toHaveProperty('temporaryPassword')
  const [u] = await db.select().from(users).where(eq(users.id, s.userId))
  expect(u).toMatchObject({ isActive: true, mustChangePassword: true })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.created')))
  expect(log.after).toMatchObject({ nim: '26FBS1001', gender: 'p' })
})

test('birth place and date are required on add, stored and read back', async () => {
  const cookie = await cookieFor(app)
  const res = await post(cookie, { birthPlace: ' Singaraja ' })
  expect(res.status).toBe(201)
  const s = await res.json()
  expect(s).toMatchObject({ birthPlace: 'Singaraja', birthDate: '2005-07-16' })
  expect(await (await call(app, 'GET', `/api/students/${s.id}`, { cookie })).json()).toMatchObject({ birthPlace: 'Singaraja', birthDate: '2005-07-16' })
  const tomorrow = witaDate(new Date(Date.now() + 24 * 3600_000))
  for (const bad of [{ birthDate: tomorrow }, { birthDate: '1949-12-31' }, { birthDate: '16/07/2005' }, { birthPlace: '  ' }, { birthPlace: 'x'.repeat(101) }]) {
    expect((await post(cookie, { nim: '26FBS1002', ...bad })).status).toBe(422)
  }
  expect((await post(cookie, { nim: '26FBS1002', birthDate: witaDate(new Date()) })).status).toBe(201)
  for (const missing of ['birthPlace', 'birthDate']) {
    const json: Record<string, unknown> = await base({ nim: '26FBS1003' })
    delete json[missing]
    expect((await call(app, 'POST', '/api/students', { cookie, json })).status).toBe(422)
  }
})

test('Data diri of a student without birth data asks for both on its first save', async () => {
  const cookie = await cookieFor(app)
  const old = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', birthPlace: null, birthDate: null })
  const res = await patch(cookie, old.profileId, { name: 'Ayu Baru' })
  expect(res.status).toBe(422)
  expect((await res.json()).error.message).toContain('Tempat lahir dan Tanggal lahir')
  // One of the two is not enough
  const half = await patch(cookie, old.profileId, { name: 'Ayu Baru', birthPlace: 'Denpasar' })
  expect(half.status).toBe(422)
  expect((await half.json()).error.message).toContain('Tanggal lahir')
  // A change outside Data diri is not held up
  expect((await patch(cookie, old.profileId, { angkatan: 27 })).status).toBe(200)
  const ok = await patch(cookie, old.profileId, { name: 'Ayu Baru', birthPlace: 'Denpasar', birthDate: '2005-07-16' })
  expect(ok.status).toBe(200)
  expect(await ok.json()).toMatchObject({ name: 'Ayu Baru', birthPlace: 'Denpasar', birthDate: '2005-07-16' })
  // Filled once, a later name change needs nothing more
  expect((await patch(cookie, old.profileId, { name: 'Ayu Lagi' })).status).toBe(200)
})

const account = (nim: string, totalFee: number, paidAmount: number) => ({ nim, name: `Nama ${nim}`, totalFee, paidAmount })
const studentRow = async (id: string) => defined((await db.select().from(students).innerJoin(studentProfiles, eq(studentProfiles.studentId, students.id)).where(eq(studentProfiles.id, id)))[0]).students
const NIM_LOCKED = 'NIM ini sudah cocok dengan data kasir, jadi hanya bisa diganti ke NIM lain yang ada di kasir.'
const KASIR_TWICE = 'NIM ini tercatat lebih dari sekali di kasir, jadi angka pembayarannya belum bisa dipakai. Minta kasir merapikan datanya dulu.'
const KASIR_MINUS = 'Kasir mencatat angka minus untuk NIM ini, jadi angka pembayarannya belum bisa dipakai. Minta kasir membetulkannya dulu.'
const KASIR_DOWN = 'Kasir tidak bisa dihubungi, jadi NIM ini belum bisa diganti. Coba lagi sebentar lagi.'

test('create takes the figures kasir has', async () => {
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 20000000, 15500000)]
  const res = await post(await cookieFor(app), { nim: ' 26fbs1001 ' })
  expect(res.status).toBe(201)
  const s = await res.json()
  expect(s).toMatchObject({ nim: '26FBS1001', totalFee: 20000000, paidAmount: 15500000, outstandingBalance: 4500000, balanceUpdatedAt: expect.any(String) })
})

test('create without the NIM in kasir still saves, with no figures', async () => {
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS9999', 1000, 1000)]
  const res = await post(await cookieFor(app))
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ totalFee: null, paidAmount: null, outstandingBalance: null, balanceUpdatedAt: null })
})

test('create while kasir is down still saves', async () => {
  fakeKasir.configured = true
  fakeKasir.down = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 1000)]
  const res = await post(await cookieFor(app))
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ totalFee: null, paidAmount: null, balanceUpdatedAt: null })
})

test('create with a negative amount in kasir still saves, with no figures', async () => {
  const cookie = await cookieFor(app)
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, -500), account('26FBS1002', -1000, 500)]
  for (const nim of ['26FBS1001', '26FBS1002']) {
    const res = await post(cookie, { nim })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ nim, totalFee: null, paidAmount: null, balanceUpdatedAt: null })
  }
})

test('create with a NIM kasir lists twice saves without figures', async () => {
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 1000), account('26fbs1001 ', 3000, 200)]
  const res = await post(await cookieFor(app))
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ totalFee: null, paidAmount: null, balanceUpdatedAt: null })
})

test('payment sent in the create body is refused', async () => {
  const res = await post(await cookieFor(app), { totalFee: 20000000, paidAmount: 15500000 })
  expect([res.status, (await res.json()).error.code]).toEqual([422, 'VALIDATION_ERROR'])
})

test('PATCH with totalFee is refused and changes nothing', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 1000, outstandingBalance: 400 })
  for (const json of [{ totalFee: 5, paidAmount: 5, outstandingBalance: 5 }, { name: 'Ayu Baru', totalFee: 5, paidAmount: 5 }]) {
    expect((await patch(cookie, s.profileId, json)).status).toBe(422)
  }
  expect(await studentRow(s.profileId)).toMatchObject({ totalFee: 1000, paidAmount: 600, outstandingBalance: 400 })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))).toHaveLength(0)
})

test('a matched NIM can\'t move to a NIM kasir doesn\'t know', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 1000, outstandingBalance: 400 })
  fakeKasir.configured = true
  // An account with a negative amount is not used, so it is no better than none, and the refusal says why (SAK-83)
  fakeKasir.accounts = [account('26FBS1001', 1000, 600), account('26FBS1003', 1000, -500), account('26FBS1004', -1000, 500)]
  for (const [nim, message] of [['26FBS1002', NIM_LOCKED], ['26FBS1003', KASIR_MINUS], ['26FBS1004', KASIR_MINUS]]) {
    const res = await patch(await cookieFor(app), s.profileId, { nim })
    expect([res.status, (await res.json()).error]).toEqual([400, { code: 'NIM_LOCKED', message }])
  }
  expect(await studentRow(s.profileId)).toMatchObject({ nim: '26FBS1001', totalFee: 1000, paidAmount: 600 })
})

test('a matched NIM can\'t move onto a NIM kasir lists twice', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 1000, outstandingBalance: 400 })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 600), account('26FBS1002', 3000, 700), account('26FBS1002', 3000, 3000)]
  const res = await patch(await cookieFor(app), s.profileId, { nim: '26FBS1002' })
  expect([res.status, (await res.json()).error]).toEqual([400, { code: 'NIM_LOCKED', message: KASIR_TWICE }])
  expect(await studentRow(s.profileId)).toMatchObject({ nim: '26FBS1001', totalFee: 1000, paidAmount: 600 })
})

test('a matched NIM can move to another kasir NIM and takes its figures', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 1000, outstandingBalance: 400 })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 600), account('26FBS1002', 3000, 700)]
  const res = await patch(await cookieFor(app), s.profileId, { nim: '26fbs1002' })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ nim: '26FBS1002', totalFee: 3000, paidAmount: 700, outstandingBalance: 2300, balanceUpdatedAt: expect.any(String) })
})

test('a matched NIM can\'t change while kasir is down', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 1000, outstandingBalance: 400 })
  fakeKasir.configured = true
  fakeKasir.down = true
  const res = await patch(cookie, s.profileId, { nim: '26FBS1002' })
  expect([res.status, (await res.json()).error]).toEqual([400, { code: 'NIM_LOCKED', message: KASIR_DOWN }])
  // The form sends the NIM with every save: unchanged, it doesn't need kasir
  expect((await patch(cookie, s.profileId, { nim: '26fbs1001', name: 'Ayu Baru' })).status).toBe(200)
  expect(await studentRow(s.profileId)).toMatchObject({ nim: '26FBS1001', totalFee: 1000, paidAmount: 600 })
})

test('a NIM kasir doesn\'t know can be corrected, and picks up kasir\'s figures when the new one matches', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: null })
  fakeKasir.configured = true
  fakeKasir.down = true
  expect(await (await patch(cookie, s.profileId, { nim: '26FBS1002' })).json()).toMatchObject({ nim: '26FBS1002', totalFee: null, paidAmount: null, balanceUpdatedAt: null })
  fakeKasir.down = false
  fakeKasir.accounts = [account('26FBS1004', 1000, 1000), account('26FBS1005', 0, 300), account('26FBS1007', 1000, -500)]
  expect(await (await patch(cookie, s.profileId, { nim: '26FBS1003' })).json()).toMatchObject({ nim: '26FBS1003', totalFee: null, paidAmount: null, balanceUpdatedAt: null })
  // A negative Sudah bayar can't be stored, so the NIM saves without figures
  expect(await (await patch(cookie, s.profileId, { nim: '26FBS1007' })).json()).toMatchObject({ nim: '26FBS1007', totalFee: null, paidAmount: null, balanceUpdatedAt: null })
  // Kasir's total of 0 is a total not set yet
  expect(await (await patch(cookie, s.profileId, { nim: '26FBS1005' })).json()).toMatchObject({ nim: '26FBS1005', totalFee: null, paidAmount: 300, balanceUpdatedAt: expect.any(String) })
  // Matched now, so it is locked to kasir NIMs
  expect((await (await patch(cookie, s.profileId, { nim: '26FBS1006' })).json()).error.code).toBe('NIM_LOCKED')
  expect(await (await patch(cookie, s.profileId, { nim: '26FBS1004' })).json()).toMatchObject({ nim: '26FBS1004', totalFee: 1000, paidAmount: 1000 })
})

test('a sync that matches the student while the NIM edit waits makes the edit refuse', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: null })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('26FBS1001', 1000, 600)]
  let res!: Promise<Response>
  await db.transaction(async (tx) => {
    // What the sync writes, held open until the edit waits on the row
    await tx.update(students).set({ totalFee: 1000, paidAmount: 600 }).where(eq(students.id, s.studentId))
    res = patch(cookie, s.profileId, { nim: '26FBS1002' })
    while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
  })
  expect([(await res).status, (await (await res).json()).error]).toEqual([400, { code: 'NIM_LOCKED', message: NIM_LOCKED }])
  expect((await studentRow(s.profileId)).nim).toBe('26FBS1001')
})

test('only Staf Akademik sees and edits the students; Pimpinan only sees them', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', totalFee: 20000000 })
  const pimpinan = await cookieFor(app, 'pimpinan')
  expect((await call(app, 'GET', '/api/students', { cookie: pimpinan })).status).toBe(200)
  expect((await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: pimpinan })).status).toBe(200)
  expect((await patch(pimpinan, s.profileId, { name: 'X' })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/export', { cookie: pimpinan })).status).toBe(403)
  for (const role of ['admin_sistem', 'dosen'] as const) {
    const cookie = await cookieFor(app, role)
    expect((await call(app, 'GET', '/api/students', { cookie })).status).toBe(403)
    expect((await call(app, 'GET', `/api/students/${s.profileId}`, { cookie })).status).toBe(403)
    expect((await patch(cookie, s.profileId, { name: 'X' })).status).toBe(403)
    expect((await call(app, 'GET', '/api/students/export', { cookie })).status).toBe(403)
  }
  expect(await (await patch(await cookieFor(app), s.profileId, { name: 'Ayu Baru' })).json()).toMatchObject({ name: 'Ayu Baru' })
})

test('Staf Keuangan is not a role: an employee cannot be given it', async () => {
  const admin = await cookieFor(app, 'admin_sistem')
  expect((await call(app, 'POST', '/api/employees', { cookie: admin, json: { name: 'X', email: 'x@spi.test', roles: ['staf_keuangan'] } })).status).toBe(422)
})

test('Angkatan and No HP are required to add a student, and Ubah cannot empty them; Kelas may stay empty', async () => {
  const cookie = await cookieFor(app)
  for (const key of ['angkatan', 'phone']) {
    const { [key]: _gone, ...without }: Record<string, unknown> = await base()
    expect((await call(app, 'POST', '/api/students', { cookie, json: without })).status, `${key} left out`).toBe(422)
    expect((await post(cookie, { [key]: null })).status, `${key} null`).toBe(422)
  }
  expect(await db.select().from(students)).toHaveLength(0)
  const s = await (await post(cookie)).json()
  expect(s).toMatchObject({ angkatan: 26, phone: '081234567890', cohort: { name: 'FBS1-26A' } })
  for (const key of ['angkatan', 'phone']) expect((await patch(cookie, s.id, { [key]: null })).status, `${key} emptied`).toBe(422)
  expect((await (await patch(cookie, s.id, { cohortId: null })).json()).cohort).toBeNull()
  expect((await (await post(cookie, { nim: '26FBS1002', cohortId: undefined })).json()).cohort).toBeNull()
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

// A kelas mixes programs (SPI, 2026-11-27): only the jurusan and the intake must match
test('a kelas must match jurusan and tahun masuk, whatever the program', async () => {
  const cookie = await cookieFor(app)
  const d2 = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A' })
  const hk = await makeCohort({ jurusan: 'HK', intakeYear: 2026, label: 'A' })
  const wrong = await post(cookie, { level: 'd1', cohortId: hk.id })
  expect(wrong.status).toBe(400)
  expect((await wrong.json()).error.code).toBe('COHORT_MISMATCH')
  const ok = await post(cookie, { level: 'd1', cohortId: d2.id })
  expect(ok.status).toBe(201)
  const s = await ok.json()
  expect(s.cohort.name).toBe('FBS2-26A')
  const moved = await patch(cookie, s.id, { intakeYear: 2025 })
  expect(moved.status).toBe(400)
  expect((await moved.json()).error.code).toBe('COHORT_MISMATCH')
  const freed = await patch(cookie, s.id, { intakeYear: 2025, cohortId: null })
  expect(freed.status).toBe(200)
  expect((await freed.json()).cohort).toBeNull()
  const history = await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, s.id))
  expect(history.map((m) => m.endedAt === null)).toEqual([false])
})

test('changing jurusan or program while in a kelas: another jurusan is refused, another program keeps the kelas', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ jurusan: 'FBS', intakeYear: 2026, label: 'A' })
  const s = await (await post(cookie, { level: 'd1', cohortId: kelas.id })).json()
  const otherJurusan = await patch(cookie, s.id, { jurusanId: await jurusanId('HK') })
  expect([otherJurusan.status, (await otherJurusan.json()).error.code]).toEqual([400, 'COHORT_MISMATCH'])
  const otherProgram = await patch(cookie, s.id, { level: 'd2' })
  expect(otherProgram.status).toBe(200)
  expect(await otherProgram.json()).toMatchObject({ level: 'd2', cohort: { id: kelas.id } })
})

test('moving a student keeps the old membership', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ label: 'A' })
  const b = await makeCohort({ label: 'B' })
  const s = await (await post(cookie, { level: 'd2', cohortId: a.id })).json()
  expect((await (await patch(cookie, s.id, { cohortId: b.id })).json()).cohort.name).toBe('FBS2-26B')
  const history = await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, s.id))
  expect(history.map((m) => [m.cohortId, m.endedAt === null])).toEqual(expect.arrayContaining([[a.id, false], [b.id, true]]))
})

test('a user can be in house, training or on leave under one NIM only', async () => {
  const cookie = await cookieFor(app)
  const first = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  // Another program, so only the one-current rule applies (the same program is SAME_PROGRAM, see student-continue)
  const older = await makeStudent({ nim: '24FBS1001', jurusan: 'HK', level: 'd1', userId: first.userId, status: 'keluar' })
  const res = await patch(cookie, older.profileId, { status: 'in_house' })
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'ANOTHER_PROFILE_ACTIVE', message: 'Mahasiswa ini sudah punya data lain yang berstatus In house, Magang atau Cuti' })
})

// The form's words for the refusals bulk Ubah status skips with its own (student-bulk.test.ts)
test('a status change through the form names what refuses it', async () => {
  const cookie = await cookieFor(app)
  const naik = await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', status: 'naik_program', statusSince: '2026-03-01' })
  const res = await patch(cookie, naik.profileId, { status: 'keluar', statusReason: 'Pindah' })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'STATUS_LOCKED', message: 'Status Naik program tidak bisa diubah: mahasiswa ini sudah lanjut ke program berikutnya. Bila lanjut programnya keliru, pakai Urungkan lanjut program di data programnya yang baru.' }])
  const late = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', statusSince: '2026-03-01' })
  const early = await patch(cookie, late.profileId, { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-02-28' })
  expect([early.status, (await early.json()).error]).toEqual([400, { code: 'PERIOD_DATE', message: 'Pilih tanggal antara 1 Mar 2026 dan hari ini: status mahasiswa ini tercatat berurutan menurut tanggal.' }])
})

test('a user has at most one current profile, enforced by the database', async () => {
  const first = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await expect(makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', userId: first.userId, status: 'cuti' })).rejects.toMatchObject({ cause: { constraint_name: 'status_periods_one_studying' } })
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd3', userId: first.userId, status: 'keluar' })
})

test.each(['pimpinan', 'admin_sistem'] as const)('%s cannot create or edit', async (role) => {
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
    const u = firstRow(await tx.insert(users).values({ name: 'Lain', email: 'ayu@mail.test', phone: '081234567890', passwordHash: 'x' }).returning({ id: users.id }))
    await tx.insert(students).values({ userId: u.id, nim: '26FBS2005', gender: 'l' })
    res = post(cookie, { nim: '26FBS9999', ...json })
    // Commit once the request waits on this transaction, so its pre-check has already passed
    while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
  })
  expect((await (await res).json()).error.code).toBe(code)
})

test('Staf Akademik fills in NIK and angkatan, changes them, and clears the NIK', async () => {
  const cookie = await cookieFor(app)
  const s = await (await post(cookie, { nik: ' 5171014501070001 ', angkatan: 25 })).json()
  expect(s).toMatchObject({ nik: '5171014501070001', angkatan: 25, intakeYear: 2026 })
  expect(await (await patch(cookie, s.id, { angkatan: 24 })).json()).toMatchObject({ nik: '5171014501070001', angkatan: 24 })
  expect(await (await patch(cookie, s.id, { nik: null })).json()).toMatchObject({ nik: null, angkatan: 24 })
  for (const bad of [{ nik: '517101450107' }, { nik: '51710145010700AB' }, { angkatan: 0 }, { angkatan: 2025 }, { angkatan: 24.5 }, { angkatan: null }]) {
    expect((await patch(cookie, s.id, bad)).status).toBe(422)
    expect((await post(cookie, { nim: '26FBS1002', ...bad })).status).toBe(422)
  }
})

test('a NIM must be letters, digits, dots, slashes or hyphens, 3 to 20 long', async () => {
  const cookie = await cookieFor(app)
  for (const nim of ['26FBS 2001', 'a@b', 'AB', 'A'.repeat(21)]) expect((await post(cookie, { nim })).status).toBe(422)
  expect((await (await post(cookie, { nim: ' 2024.fbs/001 ' })).json()).nim).toBe('2024.FBS/001')
  await expect(makeStudent({ nim: '26FBS 2002', jurusan: 'FBS', level: 'd1' })).rejects.toMatchObject({ cause: { constraint_name: 'students_nim_format' } })
})

test('the database holds Angkatan and No HP as the form and the API do', async () => {
  const s = await makeStudent({ nim: '26FBS3001', jurusan: 'FBS', level: 'd1' })
  await expect(db.update(studentProfiles).set({ angkatan: null as unknown as number }).where(eq(studentProfiles.id, s.profileId)))
    .rejects.toMatchObject({ cause: { code: '23502', column_name: 'angkatan' } })
  await expect(db.update(studentProfiles).set({ angkatan: 1000 }).where(eq(studentProfiles.id, s.profileId)))
    .rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_angkatan_range' } })
  // A No HP is stored as the API normalizes it; a student's can't be emptied, and an account without one can't become a student
  await expect(db.update(users).set({ phone: '0812 3456 7890' }).where(eq(users.id, s.userId))).rejects.toMatchObject({ cause: { constraint_name: 'users_phone_format' } })
  await expect(db.update(users).set({ phone: null }).where(eq(users.id, s.userId))).rejects.toMatchObject({ cause: { constraint_name: 'students_phone_required' } })
  const bare = await createUser({ roles: ['mahasiswa'] })
  await expect(db.insert(students).values({ userId: bare.id, nim: '26FBS3002', gender: 'l' })).rejects.toMatchObject({ cause: { constraint_name: 'students_phone_required' } })
  // A staff account may have none
  const staff = await createUser({ roles: ['staf_akademik'] })
  await db.update(users).set({ phone: '+6281234567890' }).where(eq(users.id, staff.id))
  await db.update(users).set({ phone: null }).where(eq(users.id, staff.id))
  expect(defined((await db.select({ phone: users.phone }).from(users).where(eq(users.id, staff.id)))[0]).phone).toBeNull()
})

// Training is entered only by Mulai magang and the import (M-30, L-24): the form takes no Tempat magang or dosen pembimbing
test('POST /api/students refuses ojtPartnerId as an unknown field', async () => {
  const cookie = await cookieFor(app)
  const placement = { ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id }
  for (const over of [{ ojtPartnerId: placement.ojtPartnerId }, { supervisorId: placement.supervisorId }, { status: 'training', ...placement }]) {
    const res = await post(cookie, over)
    expect([res.status, (await res.json()).error.code], JSON.stringify(over)).toEqual([422, 'VALIDATION_ERROR'])
  }
  // Nor is a new student made Training without one: Mulai magang starts Training
  const res = await post(cookie, { status: 'training' })
  expect([res.status, (await res.json()).error.code]).toEqual([400, 'USE_MULAI_MAGANG'])
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('a status carries the day it began: today for a new student, the day of each change after', async () => {
  const today = witaDate(new Date())
  const cookie = await cookieFor(app)
  const created = await (await post(cookie, { nim: '26FBS1001' })).json()
  expect(created.statusSince).toBe(today)
  const id = created.id
  await db.update(statusPeriods).set({ startedOn: '2026-02-02' }).where(eq(statusPeriods.studentProfileId, id))
  expect((await (await patch(cookie, id, { name: 'Ayu L' })).json()).statusSince).toBe('2026-02-02') // other edits keep it
  expect((await (await patch(cookie, id, { status: 'in_house' })).json()).statusSince).toBe('2026-02-02') // the same status keeps it
  expect((await (await patch(cookie, id, { status: 'cuti', statusReason: 'Sakit' })).json()).statusSince).toBe(today)
  expect((await (await call(app, 'GET', `/api/students/${id}`, { cookie })).json()).status).toBe('cuti')
})

test('Lulus is never set or changed by hand', async () => {
  const cookie = await cookieFor(app)
  expect((await post(cookie, { nim: '26FBS1001', status: 'lulus' })).status).toBe(422)
  expect((await post(cookie, { nim: '26FBS1002', status: 'alumni' })).status).toBe(422)
  const s = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  const res = await patch(cookie, s.profileId, { status: 'training' })
  expect(res.status).toBe(409)
  // It names the Urungkan that takes the Lulus back: Urungkan lulus for one made by Luluskan (or, as here, by no upload)
  expect((await res.json()).error).toEqual({ code: 'STATUS_LOCKED', message: 'Status mahasiswa yang sudah Lulus tidak bisa diubah. Bila Lulus-nya keliru, pakai Urungkan lulus dulu.' })
  expect((await patch(cookie, s.profileId, { name: 'Nama Baru' })).status).toBe(200) // everything else still edits
})

test('Cuti and Keluar need a reason, kept with the status and dropped when the student comes back', async () => {
  const cookie = await cookieFor(app)
  const { id } = await (await post(cookie)).json()
  for (const status of ['cuti', 'keluar']) {
    const res = await patch(cookie, id, { status })
    expect([res.status, (await res.json()).error.code]).toEqual([400, 'STATUS_REASON_REQUIRED'])
  }
  expect((await patch(cookie, id, { status: 'cuti', statusReason: '  ' })).status).toBe(422)
  expect(await (await patch(cookie, id, { status: 'cuti', statusReason: ' Sakit lama ' })).json()).toMatchObject({ status: 'cuti', statusReason: 'Sakit lama' })
  // Cuti to Keluar is a new status, so it needs its own reason
  expect((await (await patch(cookie, id, { status: 'keluar' })).json()).error.code).toBe('STATUS_REASON_REQUIRED')
  expect(await (await patch(cookie, id, { status: 'keluar', statusReason: 'Pindah kampus' })).json()).toMatchObject({ status: 'keluar', statusReason: 'Pindah kampus' })
  // The reason alone can be corrected, and other edits keep it
  expect((await (await patch(cookie, id, { statusReason: 'Pindah ke luar kota' })).json()).statusReason).toBe('Pindah ke luar kota')
  expect((await (await patch(cookie, id, { name: 'Ayu L' })).json()).statusReason).toBe('Pindah ke luar kota')
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated')).orderBy(desc(auditLogs.id)).offset(1).limit(1))
  expect([log.before, log.after]).toEqual([{ statusReason: 'Pindah kampus' }, { statusReason: 'Pindah ke luar kota' }])
  // Back In house the reason goes, even if one is sent
  expect(await (await patch(cookie, id, { status: 'in_house', statusReason: 'Kembali' })).json()).toMatchObject({ status: 'in_house', statusReason: null })
  expect(defined(await profileOf(id)).statusReason).toBeNull()

  // A new student entered as Keluar needs the reason too
  expect((await (await post(cookie, { nim: '26FBS1002', status: 'keluar' })).json()).error.code).toBe('STATUS_REASON_REQUIRED')
  expect(await (await post(cookie, { nim: '26FBS1002', status: 'keluar', statusReason: 'Tidak daftar ulang', statusSince: '2026-08-01' })).json()).toMatchObject({ status: 'keluar', statusReason: 'Tidak daftar ulang', statusSince: '2026-08-01' })
})

test('the day a status began can be given with the change and corrected later, but not for Lulus', async () => {
  const cookie = await cookieFor(app)
  const { id } = await (await post(cookie)).json()
  // In house since 1 Sep: a new status may not begin before it, and a corrected day stays after it
  await db.update(statusPeriods).set({ startedOn: '2026-09-01' }).where(eq(statusPeriods.studentProfileId, id))
  expect((await patch(cookie, id, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-08-31' })).status).toBe(400)
  expect((await (await patch(cookie, id, { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-01' })).json()).statusSince).toBe('2026-10-01')
  expect((await (await patch(cookie, id, { statusSince: '2026-09-15' })).json()).statusSince).toBe('2026-09-15')
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated')).orderBy(desc(auditLogs.id)).limit(1))
  expect([log.before, log.after]).toEqual([{ statusSince: '2026-10-01' }, { statusSince: '2026-09-15' }])
  for (const statusSince of ['15-09-2026', '2026-02-30', null]) expect((await patch(cookie, id, { statusSince })).status).toBe(422)

  const lulus = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-06-01' })
  const res = await patch(cookie, lulus.profileId, { statusSince: '2026-05-01' })
  expect([res.status, (await res.json()).error.code]).toEqual([409, 'STATUS_LOCKED'])
})

test('a status change never makes a student Training', async () => {
  const cookie = await cookieFor(app)
  // Back from Cuti, a student starts a new magang with Mulai magang rather than a status change
  const { profileId } = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'cuti' })
  expect((await (await patch(cookie, profileId, { status: 'training' })).json()).error.code).toBe('USE_MULAI_MAGANG')
})

test('a student who is Keluar cannot sign in, by email or NIM, until they are back', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const login = (identifier: string) => call(app, 'POST', '/api/auth/login', { json: { identifier, password: s.password } })
  const session = await loginAs(app, s)
  await patch(cookie, s.profileId, { status: 'keluar', statusReason: 'Mengundurkan diri' })
  // The session they held ends, and a new one is refused like a wrong password
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
  for (const identifier of [s.email, '26FBS1001']) {
    const res = await login(identifier)
    expect([res.status, (await res.json()).error.code]).toEqual([401, 'INVALID_CREDENTIALS'])
  }
  // Each is kept as a failed attempt: it counts toward the limit, and the audit log never shows it as a login
  const attempts = await db.select({ action: auditLogs.action }).from(auditLogs).where(and(eq(auditLogs.entityId, s.userId), inArray(auditLogs.action, ['auth.login', 'auth.login_failed']))).orderBy(auditLogs.id)
  expect(attempts.map((a) => a.action)).toEqual(['auth.login', 'auth.login_failed', 'auth.login_failed'])
  await patch(cookie, s.profileId, { status: 'in_house' })
  expect((await login('26FBS1001')).status).toBe(200)
})

test('someone who finished one program and left another can still sign in', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', userId: s.userId, status: 'keluar' })
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: '24FBS1001', password: s.password } })).status).toBe(200)
})

test('what a graduate finished is locked: program and jurusan cannot be changed on a Lulus record', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  for (const json of [{ level: 'd2' }, { jurusanId: await jurusanId('HK') }]) {
    const res = await patch(cookie, s.profileId, json)
    expect([res.status, (await res.json()).error.code]).toEqual([409, 'PROGRAM_LOCKED'])
  }
  expect(await profileOf(s.profileId)).toMatchObject({ level: 'd1', status: 'lulus' })
  // The rest of the record still edits, and a student who has not graduated can still be moved
  expect((await patch(cookie, s.profileId, { name: 'Nama Baru', angkatan: 25 })).status).toBe(200)
  const current = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1' })
  expect((await (await patch(cookie, current.profileId, { level: 'd2' })).json()).level).toBe('d2')
})

test('a session held by a student who is Keluar stops working, however it came to exist', async () => {
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const session = await loginAs(app, s)
  // Straight in the database, so no code path ends the session: the check on every request has to catch it
  await setStatus(s.profileId, 'keluar', 'Mengundurkan diri')
  expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
})

test('someone who left as a student but works here now can still sign in', async () => {
  const s = await makeStudent({ nim: '20FBS1001', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  await db.insert(userRoles).values({ userId: s.userId, role: 'staf_akademik' })
  const cookie = await loginAs(app, s)
  expect((await call(app, 'GET', '/api/students', { cookie })).status).toBe(200)
})

test('one NIK is one person: the same NIK under another student is refused', async () => {
  const cookie = await cookieFor(app)
  const nik = '5171014501070001'
  const first = await (await post(cookie, { nik })).json()
  const again = await post(cookie, { nim: '26FBS1002', nik })
  expect(again.status).toBe(409)
  expect((await again.json()).error.code).toBe('NIK_TAKEN')
  const other = await (await post(cookie, { nim: '26FBS1003' })).json()
  const edit = await patch(cookie, other.id, { nik })
  expect(edit.status).toBe(409)
  expect((await edit.json()).error.code).toBe('NIK_TAKEN')
  // Saving a record with its own NIK is no clash
  expect((await patch(cookie, first.id, { nik, name: 'Ayu L' })).status).toBe(200)

  // The database holds the rule too, for two saves at the same instant
  await expect(db.update(students).set({ nik }).where(eq(students.userId, other.userId))).rejects.toMatchObject({ cause: { constraint_name: 'students_nik_unique' } })
  const both = await Promise.all([post(cookie, { nim: '26FBS1004', nik: '5171014501070009' }), post(cookie, { nim: '26FBS1005', nik: '5171014501070009' })])
  expect(both.map((r) => r.status).sort()).toEqual([201, 409])
  // The same person's record for a second program carries the same NIK
  await setStatus(first.id, 'lulus')
  const d2 = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd2', userId: first.userId })
  expect((await (await call(app, 'GET', `/api/students/${d2.profileId}`, { cookie })).json()).nik).toBe(nik)
})

test('editing Program or Jurusan cannot give a person a second record of a program they already have', async () => {
  const cookie = await cookieFor(app)
  const d1 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  const d2 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  const res = await patch(cookie, d2.profileId, { level: 'd1' })
  expect(res.status).toBe(400)
  expect((await res.json()).error.code).toBe('SAME_PROGRAM')
  // Another jurusan is another program
  expect((await patch(cookie, d2.profileId, { level: 'd1', jurusanId: await jurusanId('HK') })).status).toBe(200)
})

test('two programs of one person share one student row and one NIM', async () => {
  const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-01-05' })
  const d2 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  expect(d2.studentId).toBe(d1.studentId)
  expect(defined((await ownerDb.execute(sql`select count(*)::int as n from students`))[0]).n).toBe(1)
})

test('payment belongs to the student: kasir\'s figures show on every program', async () => {
  const cookie = await cookieFor(app)
  const d1 = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-01-05' })
  await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('25FBS1001', 2000, 500)]
  expect(await syncKasir()).toBe(true)
  const other = await (await call(app, 'GET', `/api/students/${d1.profileId}`, { cookie })).json()
  expect(other).toMatchObject({ totalFee: 2000, paidAmount: 500, outstandingBalance: 1500 })
})

test('Tambah mahasiswa refuses an existing NIM and points to Lanjut program', async () => {
  const cookie = await cookieFor(app)
  await post(cookie, { nik: '5171014501070001' })
  const nim = await post(cookie, { name: 'Lain' })
  const nimBody = await nim.json()
  expect([nim.status, nimBody.error.code]).toEqual([409, 'NIM_TAKEN'])
  expect(nimBody.error.message).toContain('gunakan Lanjut program')
  expect(nimBody.error.message).toContain('Ayu Lestari')
  const nik = await post(cookie, { nim: '26FBS1002', nik: '5171014501070001' })
  const nikBody = await nik.json()
  expect([nik.status, nikBody.error.code]).toEqual([409, 'NIK_TAKEN'])
  expect(nikBody.error.message).toContain('gunakan Lanjut program')
  expect(nikBody.error.message).toContain('Ayu Lestari')
})

test('Asal on Tambah', async () => {
  const cookie = await cookieFor(app)
  const ok = await post(cookie, { level: 'd2', cameFromLevel: 'd1' })
  expect(ok.status).toBe(201)
  const bad = await post(cookie, { nim: '26FBS1002', level: 'd1', cameFromLevel: 'd1' })
  expect([bad.status, (await bad.json()).error.code]).toEqual([400, 'CAME_FROM_NOT_LOWER'])
})

test('Asal on the edit form', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS3101', jurusan: 'FBS', level: 'd2' })
  expect((await (await patch(cookie, s.profileId, { cameFromLevel: 'd1' })).json()).origin).toMatchObject({ kind: 'sebelum_sistem', fromLevel: 'd1' })
  const notLower = await patch(cookie, s.profileId, { cameFromLevel: 'd2' })
  expect([notLower.status, (await notLower.json()).error.code]).toEqual([400, 'CAME_FROM_NOT_LOWER'])
  // An entry that came through Lanjut program has its asal in the entry before it
  const d3 = await (await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie, json: { level: 'd3', jurusanId: await jurusanId('FBS'), intakeYear: 2027, angkatan: 27, cohortId: await kelasFor({ jurusanId: await jurusanId('FBS'), level: 'd3', intakeYear: 2027 }) } })).json()
  const continued = await patch(cookie, d3.id, { cameFromLevel: 'd1' })
  expect([continued.status, (await continued.json()).error.code]).toEqual([400, 'CAME_FROM_CONTINUED'])
  expect(defined((await db.select({ cameFromLevel: studentProfiles.cameFromLevel }).from(studentProfiles).where(eq(studentProfiles.id, d3.id)))[0]).cameFromLevel).toBeNull()
})

test('program can be corrected while its classes are untouched (owner, 2026-12-08)', async () => {
  const cookie = await cookieFor(app)
  const free = await makeStudent({ nim: '26FBS3001', jurusan: 'FBS', level: 'd1' })
  expect((await patch(cookie, free.profileId, { level: 'd2' })).status).toBe(200)
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const term = await makeTerm({ isActive: true })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  // Entered as D1 by mistake: joined the kelas's class at once, nothing entered yet
  const wrong = await makeStudent({ nim: '26FBS3003', cohortId: kelas.id })
  await db.insert(enrollments).values({ studentProfileId: wrong.profileId, offeringId: o.id, source: 'kelas' })
  expect((await patch(cookie, wrong.profileId, { level: 'd2' })).status).toBe(200)
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, wrong.profileId))).toEqual([])
  const log = firstRow(await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.updated'), eq(auditLogs.entityId, wrong.profileId))))
  expect(log.after).toMatchObject({ level: 'd2', classesDropped: 1 })
  // A row with a nilai, or one added by hand, keeps the program
  for (const [nim, row] of [['26FBS3002', { source: 'kelas' as const, scoreUjian: '70' }], ['26FBS3004', { source: 'manual' as const }]] as const) {
    const held = await makeStudent({ nim, cohortId: kelas.id })
    await db.insert(enrollments).values({ studentProfileId: held.profileId, offeringId: o.id, ...row })
    const res = await patch(cookie, held.profileId, { level: 'd2' })
    expect([res.status, (await res.json()).error.code]).toEqual([409, 'PROGRAM_HAS_CLASSES'])
  }
})

// SAK-23: nilai sebelum sistem were imported for this program and jurusan; the import would refuse them for another
test('program and jurusan stay while nilai sebelum sistem exist, and change once they are deleted', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  const g = firstRow(await db.insert(priorCourseGrades).values({ studentProfileId: s.profileId, courseId: (await makeCourse('MK501')).id, semester: 5, sks: 3, score: '80' }).returning())
  const MSG = 'Program dan jurusan tidak bisa diubah selama mahasiswa ini punya nilai sebelum sistem. Hapus dulu nilai sebelum sistemnya, lalu ubah program atau jurusannya.'
  for (const change of [{ level: 'd1' }, { jurusanId: await jurusanId('HK') }]) {
    const res = await patch(cookie, s.profileId, change)
    expect([res.status, (await res.json()).error]).toEqual([409, { code: 'PROGRAM_HAS_PRIOR_GRADES', message: MSG }])
  }
  expect(defined((await db.select({ level: studentProfiles.level }).from(studentProfiles).where(eq(studentProfiles.id, s.profileId)))[0]).level).toBe('d3')
  await db.delete(priorCourseGrades).where(eq(priorCourseGrades.id, g.id))
  expect((await patch(cookie, s.profileId, { level: 'd1' })).status).toBe(200)
})

test('a program fix keeps a class staff took the student out of, so the new kurikulum doesn\'t put them back (audit 2026-12-09)', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const term = await makeTerm({ isActive: true })
  const mk = await makeCourse('MK101')
  for (const level of ['d1', 'd2'] as const) await makePackage({ jurusan: 'FBS', level, semester: 1, courseIds: [mk.id] })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning())
  const s = await makeStudent({ nim: '26FBS3005', cohortId: kelas.id })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, source: 'kelas', leftReason: 'removed', leftAt: new Date() })
  expect((await patch(cookie, s.profileId, { level: 'd2' })).status).toBe(200)
  expect(await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId))).toEqual([{ leftReason: 'removed' }])
})

test('the database takes a paid amount above the total, and a paid amount without a total', async () => {
  const s = await makeStudent({ nim: '26FBS1009', jurusan: 'FBS', level: 'd1', totalFee: 1000 })
  const set = (v: Partial<typeof students.$inferInsert>) => db.update(students).set(v).where(eq(students.id, s.studentId))
  await set({ totalFee: 1000, paidAmount: 1500 })
  await set({ totalFee: null, paidAmount: 500 })
  await expect(set({ paidAmount: -1 })).rejects.toMatchObject({ cause: { constraint_name: 'students_paid_min' } })
  await expect(set({ totalFee: -1, paidAmount: 0 })).rejects.toMatchObject({ cause: { constraint_name: 'students_total_min' } })
  await expect(set({ totalFee: 1000, paidAmount: null })).rejects.toMatchObject({ cause: { constraint_name: 'students_total_needs_paid' } })
})

// Gelombang masuk (spec 2026-11-22-gelombang-masuk-design.md)
test('a student only joins a kelas of the same gelombang', async () => {
  const cookie = await cookieFor(app)
  const reg = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A' })
  const nr = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', intakeWave: 'non_reguler' })
  const wrong = await post(cookie, { level: 'd2', intakeWave: 'non_reguler', cohortId: reg.id })
  expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, 'COHORT_MISMATCH'])
  const ok = await post(cookie, { level: 'd2', intakeWave: 'non_reguler', cohortId: nr.id })
  expect(ok.status).toBe(201)
  const s = await ok.json()
  expect(s).toMatchObject({ intakeWave: 'non_reguler', cohort: { name: 'FBS2-26NA' } })
  const stuck = await patch(cookie, s.id, { intakeWave: 'reguler' })
  expect([stuck.status, (await stuck.json()).error.code]).toEqual([400, 'COHORT_MISMATCH'])
  const moved = await patch(cookie, s.id, { intakeWave: 'reguler', cohortId: reg.id })
  expect(moved.status).toBe(200)
  expect(await moved.json()).toMatchObject({ intakeWave: 'reguler', cohort: { id: reg.id } })
  const log = (await (await call(app, 'GET', `/api/audit-logs?action=student.updated&entityId=${s.id}`, { cookie: await cookieFor(app, 'admin_sistem') })).json()).items[0]
  expect(log).toMatchObject({ before: { intakeWave: 'non_reguler' }, after: { intakeWave: 'reguler' } })
})

test('a new student sent without a gelombang takes the one of their kelas', async () => {
  const cookie = await cookieFor(app)
  const nr = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', intakeWave: 'non_reguler' })
  const res = await post(cookie, { level: 'd2', cohortId: nr.id })
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ intakeWave: 'non_reguler', cohort: { id: nr.id } })
})

test('the test helper finds or makes the kelas of the asked gelombang', async () => {
  const s = { jurusanId: await jurusanId('FBS'), level: 'd2' as const, intakeYear: 2026 }
  const reg = await kelasFor(s)
  const nr = await kelasFor({ ...s, intakeWave: 'non_reguler' })
  expect(nr).not.toBe(reg)
  expect(await kelasFor({ ...s, intakeWave: 'non_reguler' })).toBe(nr)
})

// SAK-75: Keluarkan and Tambah mahasiswa send the kelas the page saw; a move a colleague made since is not undone
test('a kelas change from a page that saw another kelas is refused, naming where the student is now', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const b = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'B' })
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2026, cohortId: a.id })
  const loose = await makeStudent({ nim: '26FBS1002', jurusan: 'FBS', level: 'd1', intakeYear: 2026 })
  expect((await patch(cookie, s.profileId, { cohortId: b.id })).status).toBe(200)
  const out = await patch(cookie, s.profileId, { cohortId: null, fromCohortId: a.id })
  expect([out.status, (await out.json()).error]).toEqual([409, { code: 'STUDENT_CHANGED', message: 'Mahasiswa ini sudah di kelas FBS1-26B, bukan kelas yang tampil di halaman ini. Muat ulang halamannya, lalu ulangi bila masih perlu.' }])
  expect((await patch(cookie, loose.profileId, { cohortId: b.id })).status).toBe(200)
  const add = await patch(cookie, loose.profileId, { cohortId: a.id, fromCohortId: null })
  expect([add.status, (await add.json()).error?.message]).toEqual([409, 'Mahasiswa ini sudah di kelas FBS1-26B, bukan kelas yang tampil di halaman ini. Muat ulang halamannya, lalu ulangi bila masih perlu.'])
  // The kelas the page saw: the change goes through
  expect((await patch(cookie, s.profileId, { cohortId: null, fromCohortId: b.id })).status).toBe(200)
})
