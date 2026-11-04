import { expect, test } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { XLSX_MIME } from '../src/lib/openapi.ts'
import { users } from '../src/modules/auth/schema.ts'
import { cohortMemberships, studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, jurusanId, makeCohort, makeStudent, readXlsx, sheetFile, upload } from './helpers.ts'

const app = createApp()

const HEAD = ['Nama', 'Email', 'No HP', 'Jurusan', 'Jenjang', 'Angkatan', 'Kelas', 'NIM']
const addStudent = async (cookie: string, json: object) => (await call(app, 'POST', '/api/students', { cookie, json })).json()

test('each intake year, jurusan and level has its own NIM sequence', async () => {  // spec §9
  const cookie = await cookieFor(app)
  const fbsD2 = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026 })
  const hkfD2 = await makeCohort({ jurusan: 'HKF', level: 'd2', intakeYear: 2026 })
  const fbsD1 = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026 })
  const nims = []
  for (const cohortId of [fbsD2.id, fbsD2.id, hkfD2.id, fbsD1.id]) nims.push((await addStudent(cookie, { name: 'X', cohortId })).student.nim)
  expect(nims).toEqual(['26FBS2001', '26FBS2002', '26HKF2001', '26FBS1001'])
})

test('hand-entered NIMs are kept uppercase and the sequence continues after them', async () => {  // Review Focus 3
  const cookie = await cookieFor(app)
  const { id: cohortId } = await makeCohort()
  expect((await addStudent(cookie, { name: 'A', cohortId, nim: ' 26fbs2005 ' })).student.nim).toBe('26FBS2005')
  expect((await addStudent(cookie, { name: 'B', cohortId })).student.nim).toBe('26FBS2006')
  expect((await addStudent(cookie, { name: 'C', cohortId, nim: '26FBS2005' })).error.code).toBe('NIM_TAKEN')
})

test('students created at the same moment never share a NIM', async () => {  // spec §9, Review Focus 3
  const cookie = await cookieFor(app)
  const { id: cohortId } = await makeCohort()
  const made = await Promise.all(Array.from({ length: 5 }, (_, i) => addStudent(cookie, { name: `S${i}`, cohortId })))
  expect(made.map((m) => m.student.nim).sort()).toEqual(['26FBS2001', '26FBS2002', '26FBS2003', '26FBS2004', '26FBS2005'])
})

test('the student import creates accounts and hands them over once as an xlsx', async () => {  // Review Focus 4
  await makeCohort()
  const file = await sheetFile([HEAD, ['Ayu', 'Ayu@Mail.test', 81234567890, 'FBS', 'D2', 2026, 'A', null], ['Bayu', null, null, 'fbs', 'd2', 2026, 'a', null]])
  const res = await upload(app, '/api/students/import', { cookie: await cookieFor(app), file })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe(XLSX_MIME)
  expect(res.headers.get('cache-control')).toContain('no-store')
  const [header, ...rows] = await readXlsx(res)
  expect(header).toEqual(['NIM', 'Nama', 'Email', 'Kelas', 'Kata Sandi Sementara'])
  expect(rows.map((r) => r.slice(0, 4))).toEqual([['26FBS2001', 'Ayu', 'ayu@mail.test', 'FBS D2 2026 A'], ['26FBS2002', 'Bayu', '', 'FBS D2 2026 A']])
  const login = await call(app, 'POST', '/api/auth/login', { json: { identifier: 'ayu@mail.test', password: rows[0][4] } })
  expect((await login.json()).user.mustChangePassword).toBe(true)
  expect((await db.select().from(users).where(eq(users.email, 'ayu@mail.test')))[0].phone).toBe('081234567890')
})

test('a student import with one bad row writes nothing and uses up no NIM', async () => {  // spec §9, Review Focus 2
  const { id: cohortId } = await makeCohort()
  await makeStudent({ cohortId, nim: '25FBS2001', email: 'lama@mail.test' })
  const before = await db.select().from(users)
  const bad = await sheetFile([HEAD,
    ['Ayu', 'ayu@mail.test', null, 'FBS', 'D2', 2026, 'A', null],
    ['Bayu', null, null, 'FBS', 'D2', 2026, 'Z', null],
    ['Citra', 'AYU@mail.test', null, 'FBS', 'D2', 2026, 'A', null],
    ['Dewi', null, null, 'FBS', 'D2', 2026, 'A', '25fbs2001'],
    ['Eka', 'lama@mail.test', '12', 'FBS', 'D2', 2026, 'A', null],
  ])
  const cookie = await cookieFor(app)
  expect((await (await upload(app, '/api/students/import', { cookie, file: bad })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Kelas', message: 'Kelas FBS D2 2026 Z tidak ditemukan' },
    { row: 4, column: 'Email', message: 'Email ayu@mail.test muncul lebih dari sekali' },
    { row: 5, column: 'NIM', message: 'NIM sudah digunakan' },
    { row: 6, column: 'Email', message: 'Email sudah digunakan' },
    { row: 6, column: 'No HP', message: 'Nomor HP tidak valid' },
  ])
  expect(await db.select().from(users)).toHaveLength(before.length + 1) // only cookieFor's user
  const ok = await upload(app, '/api/students/import', { cookie, file: await sheetFile([HEAD, ['Ayu', null, null, 'FBS', 'D2', 2026, 'A', null]]) })
  expect((await readXlsx(ok))[1][0]).toBe('26FBS2001')
})

test('in an import, rows with a NIM are saved before NIMs are generated', async () => {
  await makeCohort()
  const file = await sheetFile([HEAD, ['Ayu', null, null, 'FBS', 'D2', 2026, 'A', null], ['Bayu', null, null, 'FBS', 'D2', 2026, 'A', '26FBS2001']])
  const rows = (await readXlsx(await upload(app, '/api/students/import', { cookie: await cookieFor(app), file }))).slice(1)
  expect(rows.map((r) => [r[1], r[0]])).toEqual([['Ayu', '26FBS2002'], ['Bayu', '26FBS2001']])
})

test('moving a student keeps the old membership, and the cohort must match', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ label: 'A' })
  const b = await makeCohort({ label: 'B' })
  const other = await makeCohort({ jurusan: 'HKF' })
  const { student } = await addStudent(cookie, { name: 'Ayu', cohortId: a.id })
  expect((await (await call(app, 'PATCH', `/api/students/${student.id}`, { cookie, json: { cohortId: b.id } })).json()).cohort.name).toBe('FBS D2 2026 B')
  const history = await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, student.id))
  expect(history.map((m) => [m.cohortId, m.endedAt === null])).toEqual(expect.arrayContaining([[a.id, false], [b.id, true]]))
  expect((await (await call(app, 'PATCH', `/api/students/${student.id}`, { cookie, json: { cohortId: other.id } })).json()).error.code).toBe('COHORT_MISMATCH')
})

test('a user has at most one aktif profile, enforced by the database', async () => {
  const { id: cohortId } = await makeCohort()
  const s = await makeStudent({ cohortId, nim: '26FBS2001' })
  await expect(makeStudent({ cohortId, nim: '26FBS2002', userId: s.userId })).rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_one_aktif' } })
  await makeStudent({ cohortId, nim: '26FBS2003', userId: s.userId, status: 'lulus' })
})

test('Keuangan can list students but not add them', async () => {
  const cookie = await cookieFor(app, 'staf_keuangan')
  expect((await call(app, 'GET', '/api/students?status=aktif', { cookie })).status).toBe(200)
  expect((await call(app, 'POST', '/api/students', { cookie, json: { name: 'X', cohortId: (await makeCohort()).id } })).status).toBe(403)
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
  const { id: cohortId } = await makeCohort()
  let res!: Promise<Response>
  await db.transaction(async (tx) => {
    const [u] = await tx.insert(users).values({ name: 'Lain', email: 'ayu@mail.test', passwordHash: 'x' }).returning({ id: users.id })
    await tx.insert(studentProfiles).values({ userId: u.id, nim: '26FBS2005', jurusanId: await jurusanId('FBS'), level: 'd2' })
    res = call(app, 'POST', '/api/students', { cookie, json: { name: 'Ayu', cohortId, ...json } })
    // Commit once the request waits on this transaction, so its pre-check has already passed
    while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
  })
  expect((await (await res).json()).error.code).toBe(code)
})

test('a full NIM sequence answers NIM_EXHAUSTED', async () => {
  const { id: cohortId } = await makeCohort()
  await makeStudent({ cohortId, nim: '26FBS2999' })
  expect((await addStudent(await cookieFor(app), { name: 'X', cohortId })).error.code).toBe('NIM_EXHAUSTED')
})

test('making a second profile aktif answers ANOTHER_PROFILE_ACTIVE', async () => {
  const { id: cohortId } = await makeCohort()
  const s = await makeStudent({ cohortId, nim: '24FBS1001' })
  const older = await makeStudent({ cohortId, nim: '26FBS2001', userId: s.userId, status: 'lulus' })
  const res = await call(app, 'PATCH', `/api/students/${older.profileId}`, { cookie: await cookieFor(app), json: { status: 'aktif' } })
  expect((await res.json()).error.code).toBe('ANOTHER_PROFILE_ACTIVE')
})

test('a hand-entered NIM must be letters, digits, dots, slashes or hyphens, 3 to 20 long', async () => {
  const cookie = await cookieFor(app)
  const { id: cohortId } = await makeCohort()
  for (const nim of ['26FBS 2001', 'a@b', 'AB', 'A'.repeat(21)]) expect((await call(app, 'POST', '/api/students', { cookie, json: { name: 'X', cohortId, nim } })).status).toBe(422)
  expect((await addStudent(cookie, { name: 'Legacy', cohortId, nim: ' 2024.fbs/001 ' })).student.nim).toBe('2024.FBS/001')
  const file = await sheetFile([HEAD, ['Ayu', null, null, 'FBS', 'D2', 2026, 'A', '26FBS 2001']])
  expect((await (await upload(app, '/api/students/import', { cookie, file })).json()).error.details.errors).toEqual([
    { row: 2, column: 'NIM', message: 'NIM hanya boleh huruf, angka, titik, garis miring atau tanda hubung, 3-20 karakter' },
  ])
  await expect(makeStudent({ cohortId, nim: '26FBS 2002' })).rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_nim_format' } })
})
