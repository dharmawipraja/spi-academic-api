import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { users } from '../src/modules/auth/schema.ts'
import { and, eq, sql } from 'drizzle-orm'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { call, cookieFor, createUser, loginAs, makeCourse, makeDosen, makePartner, makeStudent, readXlsx, sheetFile, upload } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

test('Pegawai lists everyone with a staff or lecturer role, with or without a profile', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  await createUser({ name: 'Sari', roles: ['mahasiswa'] })
  await createUser({ name: 'Budi', roles: ['dosen'] })
  const list = await (await call(app, 'GET', '/api/employees', { cookie })).json()
  expect(list.items.map((e: { name: string }) => e.name)).toEqual(['Budi', 'Test User'])
  expect(list.items[0]).toMatchObject({ employeeNumber: null, position: null, roles: ['dosen'] })
})

test('creating an employee sets roles, and a first edit creates the profile with a unique NIP', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  const res = await call(app, 'POST', '/api/employees', { cookie, json: { name: 'Budi', email: 'budi@spi.test', roles: ['dosen', 'staf_akademik'], employeeNumber: '1987' } })
  const { employee, temporaryPassword } = await res.json()
  expect(employee.roles).toEqual(['staf_akademik', 'dosen'])
  expect(temporaryPassword).toHaveLength(10)
  const other = await createUser({ roles: ['dosen'] })
  expect((await call(app, 'PATCH', `/api/employees/${other.id}`, { cookie, json: { position: 'Dosen Tetap' } })).status).toBe(200)
  expect((await (await call(app, 'PATCH', `/api/employees/${other.id}`, { cookie, json: { employeeNumber: '1987' } })).json()).error.code).toBe('EMPLOYEE_NUMBER_TAKEN')
})

test('Staf Akademik can look up and download employees; only Admin Sistem changes them', async () => {
  const cookie = await cookieFor(app, 'staf_akademik')
  const other = await createUser({ roles: ['dosen'] })
  expect((await call(app, 'GET', '/api/employees', { cookie })).status).toBe(200)
  expect((await call(app, 'GET', '/api/employees/export', { cookie })).status).toBe(200)
  expect((await call(app, 'POST', '/api/employees', { cookie, json: { name: 'X', email: 'x@spi.test', roles: ['dosen'] } })).status).toBe(403)
  expect((await call(app, 'PATCH', `/api/employees/${other.id}`, { cookie, json: { position: 'X' } })).status).toBe(403)
  expect((await call(app, 'GET', '/api/employees/import-template', { cookie })).status).toBe(403)
  expect((await upload(app, '/api/employees/import', { cookie, file: await sheetFile([['Nama', 'Email', 'No HP', 'NIP', 'Jabatan', 'Peran']]) })).status).toBe(403)
})

test.each(['pimpinan', 'dosen'] as const)('%s cannot list or download employees', async (role) => {
  const cookie = await cookieFor(app, role)
  expect((await call(app, 'GET', '/api/employees', { cookie })).status).toBe(403)
  expect((await call(app, 'GET', '/api/employees/export', { cookie })).status).toBe(403)
})

test('employee filters combine, each counted with the others applied, and the download follows them', async () => {
  const cookie = await cookieFor(app, 'admin_sistem') // Test User, an active Admin Sistem
  const ketut = await createUser({ name: 'Ketut Ardana', roles: ['dosen'] })
  await createUser({ name: 'Ayu Lestari', roles: ['dosen'], isActive: false })
  await createUser({ name: 'Budi Santoso', roles: ['staf_akademik', 'dosen'] })
  await createUser({ name: 'Sari', roles: ['mahasiswa'] })
  await call(app, 'PATCH', `/api/employees/${ketut.id}`, { cookie, json: { employeeNumber: '1002', position: 'Dosen Tetap' } })
  const list = async (qs = '') => (await call(app, 'GET', `/api/employees${qs}`, { cookie })).json()
  const counts = (f: { value: string; count: number }[]) => Object.fromEntries(f.map((x) => [x.value, x.count]))
  const names = (r: { items: { name: string }[] }) => r.items.map((e) => e.name)

  const all = await list()
  expect(all.total).toBe(4)
  expect(counts(all.facets.role)).toEqual({ admin_sistem: 1, staf_akademik: 1, pimpinan: 0, dosen: 3 })
  expect(counts(all.facets.status)).toEqual({ aktif: 3, nonaktif: 1 })
  const dosen = await list('?role=dosen&role=pimpinan')
  expect(names(dosen)).toEqual(['Ayu Lestari', 'Budi Santoso', 'Ketut Ardana'])
  expect(counts(dosen.facets.status)).toEqual({ aktif: 2, nonaktif: 1 })
  expect(counts((await list('?status=aktif')).facets.role)).toMatchObject({ dosen: 2, admin_sistem: 1 })
  expect(names(await list('?status=nonaktif'))).toEqual(['Ayu Lestari'])
  expect(names(await list('?search=dosen tetap'))).toEqual(['Ketut Ardana'])
  expect(names(await list('?sort=employeeNumber')).slice(0, 2)).toEqual(['Ketut Ardana', 'Ayu Lestari'])
  expect(names(await list('?sort=employeeNumber&dir=desc'))[0]).toBe('Ketut Ardana')
  expect(names(await list('?sort=status')).at(-1)).toBe('Ayu Lestari')

  const rows = await readXlsx(await call(app, 'GET', '/api/employees/export?role=dosen', { cookie }))
  expect(rows[0]).toEqual(['Nama', 'NIP', 'Jabatan', 'Mata Kuliah', 'Peran', 'Email', 'No HP', 'Status'])
  expect(rows.slice(1).map((r) => [r[0], r[1], r[4], r[7]])).toEqual([
    ['Ayu Lestari', '', 'Dosen', 'Nonaktif'],
    ['Budi Santoso', '', 'Staf Akademik, Dosen', 'Aktif'],
    ['Ketut Ardana', '1002', 'Dosen', 'Aktif'],
  ])
})

test('a user without an employee role is not found as an employee', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  const student = await createUser({ roles: ['mahasiswa'] })
  expect((await call(app, 'PATCH', `/api/employees/${student.id}`, { cookie, json: { position: 'X' } })).status).toBe(404)
})

test('the employee import reads roles the way SPI writes them, all or nothing', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  const head = ['Nama', 'Email', 'No HP', 'NIP', 'Jabatan', 'Peran']
  const bad = await sheetFile([head,
    ['Budi', 'budi@spi.test', null, null, 'Dosen Tetap', 'Dosen; staf akademik'],
    ['Sari', 'sari@spi.test', null, null, null, 'Mahasiswa'],
    ['Rina', 'rina@spi.test', null, null, null, 'Rektor; Dosen; Dekan'],
    ['Dewi', 'dewi@spi.test', null, '1'.repeat(51), 'x'.repeat(201), 'dosen'],
  ])
  expect((await (await upload(app, '/api/employees/import', { cookie, file: bad })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Peran', message: 'Peran "Mahasiswa" tidak dikenal' },
    { row: 4, column: 'Peran', message: 'Peran "Rektor", "Dekan" tidak dikenal' },
    { row: 5, column: 'NIP', message: 'Isi tidak valid' },
    { row: 5, column: 'Jabatan', message: 'Isi tidak valid' },
  ])
  const ok = await upload(app, '/api/employees/import', { cookie, file: await sheetFile([head, ['Budi', 'budi@spi.test', null, null, 'Dosen Tetap', 'Dosen; staf akademik']]) })
  const sheet = await readXlsx(ok)
  const header = sheet[0]
  const row = defined(sheet[1], 'Budi\'s row')
  expect(header).toEqual(['Nama', 'Email', 'Peran', 'Kata Sandi Sementara'])
  expect(row.slice(0, 3)).toEqual(['Budi', 'budi@spi.test', 'Staf Akademik, Dosen'])
})

test('the employee import rejects a repeated or taken NIP and email', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  await createUser({ email: 'taken@spi.test', roles: ['dosen'] })
  const head = ['Nama', 'Email', 'No HP', 'NIP', 'Jabatan', 'Peran']
  const file = await sheetFile([head,
    ['A', 'a@spi.test', null, '1', null, 'dosen'],
    ['B', 'a@spi.test', null, '1', null, 'staf_akademik'],
    ['C', 'taken@spi.test', null, null, null, 'pimpinan'],
  ])
  expect((await (await upload(app, '/api/employees/import', { cookie, file })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Email', message: 'Email a@spi.test muncul lebih dari sekali' },
    { row: 3, column: 'NIP', message: 'NIP 1 muncul lebih dari sekali' },
    { row: 4, column: 'Email', message: 'Email sudah digunakan' },
  ])
})

test('a dry run of the employee import answers with the count, makes no account and hands out no password file', async () => {
  const cookie = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const file = () => sheetFile([['Nama', 'Email', 'No HP', 'NIP', 'Jabatan', 'Peran'], ['Budi', 'budi@spi.test', null, null, 'Dosen Tetap', 'Dosen']])
  const before = (await db.select().from(users)).length
  const dry = await upload(app, '/api/employees/import?dryRun=1', { cookie, file: await file() })
  expect(dry.headers.get('content-type')).toContain('application/json')
  expect(await dry.json()).toEqual({ imported: 1 })
  expect(await db.select().from(users)).toHaveLength(before)
  const real = await upload(app, '/api/employees/import', { cookie, file: await file() })
  expect(real.headers.get('content-type')).toContain('spreadsheetml')
  expect(await db.select().from(users)).toHaveLength(before + 1)
})

const codes = (e: { courses: { code: string }[] }) => e.courses.map((c) => c.code)

test('a dosen gets mata kuliah on create and Staf Akademik can change them', async () => {
  const admin = await cookieFor(app, 'admin_sistem')
  const staf = await cookieFor(app, 'staf_akademik')
  const a = await makeCourse('HK101')
  const b = await makeCourse('FB201')
  const res = await call(app, 'POST', '/api/employees', { cookie: admin, json: { name: 'Budi', email: 'budi@spi.test', roles: ['dosen'], courseIds: [a.id, b.id, a.id] } })
  expect(res.status).toBe(201)
  const { employee } = await res.json()
  expect(codes(employee)).toEqual(['FB201', 'HK101'])
  const put = await call(app, 'PUT', `/api/employees/${employee.userId}/courses`, { cookie: staf, json: { courseIds: [b.id] } })
  expect(put.status).toBe(200)
  expect(codes(await put.json())).toEqual(['FB201'])
  const audit = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'employee.courses_set'), eq(auditLogs.entityId, employee.userId)))
  expect(audit).toHaveLength(1)
  expect(audit[0]).toMatchObject({ before: { courses: ['FB201', 'HK101'] }, after: { courses: ['FB201'] } })
})

test('mata kuliah only belong to dosen', async () => {
  const admin = await cookieFor(app, 'admin_sistem')
  const staf = await cookieFor(app, 'staf_akademik')
  const a = await makeCourse('HK101')
  const other = await createUser({ roles: ['staf_akademik'] })
  const dosen = await createUser({ roles: ['dosen'] })
  const put = (cookie: string, id: string, courseIds: string[]) => call(app, 'PUT', `/api/employees/${id}/courses`, { cookie, json: { courseIds } })
  expect((await (await put(admin, other.id, [a.id])).json()).error.code).toBe('NOT_A_LECTURER')
  const hidden = await put(staf, other.id, [a.id])
  expect(hidden.status).toBe(404)
  expect((await hidden.json()).error.code).toBe('EMPLOYEE_NOT_FOUND')
  const unknown = await put(staf, dosen.id, ['00000000-0000-4000-8000-000000000000'])
  expect(unknown.status).toBe(422)
  expect((await unknown.json()).error.code).toBe('VALIDATION_ERROR')
  const created = await call(app, 'POST', '/api/employees', { cookie: admin, json: { name: 'P', email: 'p@spi.test', roles: ['pimpinan'], courseIds: [a.id] } })
  expect(created.status).toBe(400)
  expect((await created.json()).error.code).toBe('NOT_A_LECTURER')
})

test('deleting a course removes it from dosen lists', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const a = await makeCourse('HK101')
  const dosen = await createUser({ roles: ['dosen'] })
  expect((await call(app, 'PUT', `/api/employees/${dosen.id}/courses`, { cookie: staf, json: { courseIds: [a.id] } })).status).toBe(200)
  expect((await call(app, 'DELETE', `/api/courses/${a.id}`, { cookie: staf })).status).toBe(204)
  const list = await (await call(app, 'GET', '/api/employees', { cookie: staf })).json()
  expect(list.items.find((e: { userId: string }) => e.userId === dosen.id).courses).toEqual([])
})

test('Staf Akademik sees only dosen, Admin Sistem everyone', async () => {
  const staf = await loginAs(app, await createUser({ name: 'Staf', roles: ['staf_akademik'] }))
  await createUser({ name: 'Dosen A', roles: ['dosen'] })
  await createUser({ name: 'Dosen B', roles: ['dosen'], isActive: false })
  await createUser({ name: 'Pimpinan', roles: ['pimpinan'] })
  const list = await (await call(app, 'GET', '/api/employees', { cookie: staf })).json()
  expect(list.items.map((e: { name: string }) => e.name)).toEqual(['Dosen A', 'Dosen B'])
  expect(list.total).toBe(2)
  expect(Object.fromEntries(list.facets.status.map((f: { value: string; count: number }) => [f.value, f.count]))).toEqual({ aktif: 1, nonaktif: 1 })
  const sheet = await readXlsx(await call(app, 'GET', '/api/employees/export', { cookie: staf }))
  expect(sheet.slice(1).map((r) => r[0])).toEqual(['Dosen A', 'Dosen B'])
  // A Peran filter the Dosen page has no control for (an old bookmark) doesn't empty the list
  expect((await (await call(app, 'GET', '/api/employees?role=pimpinan', { cookie: staf })).json()).total).toBe(2)
  expect((await readXlsx(await call(app, 'GET', '/api/employees/export?role=pimpinan', { cookie: staf }))).length).toBe(3)
  const both = await loginAs(app, await createUser({ name: 'Both', roles: ['staf_akademik', 'admin_sistem'] }))
  expect((await (await call(app, 'GET', '/api/employees', { cookie: both })).json()).total).toBe(5)
})

test('search matches a mata kuliah code or name, still dosen only for Staf Akademik', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const a = await makeCourse('HK101')
  const dosen = await createUser({ name: 'Ketut', roles: ['dosen'] })
  await call(app, 'PUT', `/api/employees/${dosen.id}/courses`, { cookie: staf, json: { courseIds: [a.id] } })
  await createUser({ name: 'HK101 Staf', roles: ['staf_akademik'] })
  const names = async (q: string) => (await (await call(app, 'GET', `/api/employees?search=${q}`, { cookie: staf })).json()).items.map((e: { name: string }) => e.name)
  expect(await names('hk101')).toEqual(['Ketut'])
  expect(await names('Mata%20Kuliah%20HK')).toEqual(['Ketut'])
  const sheet = await readXlsx(await call(app, 'GET', '/api/employees/export', { cookie: staf }))
  const col = defined(sheet[0]).indexOf('Mata Kuliah')
  expect(col).toBe(3)
  expect(defined(sheet[1])[col]).toBe('HK101')
})

test('Staf Akademik switches a dosen-only account off and on', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const dosen = await createUser({ roles: ['dosen'] })
  const dosenCookie = await loginAs(app, dosen)
  const set = (isActive: boolean) => call(app, 'PATCH', `/api/employees/${dosen.id}/status`, { cookie: staf, json: { isActive } })
  const off = await set(false)
  expect(off.status).toBe(200)
  expect((await off.json()).isActive).toBe(false)
  expect((await call(app, 'GET', '/api/auth/me', { cookie: dosenCookie })).status).toBe(401)
  expect((await (await set(true)).json()).isActive).toBe(true)
})

test('an inactive dosen can still get mata kuliah, and switching off again or back on works', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const mk = await makeCourse('HK201')
  const dosen = await createUser({ roles: ['dosen'], isActive: false })
  const courses = await call(app, 'PUT', `/api/employees/${dosen.id}/courses`, { cookie: staf, json: { courseIds: [mk.id] } })
  expect(courses.status).toBe(200)
  expect(await courses.json()).toMatchObject({ isActive: false, courses: [{ code: 'HK201' }] })
  const set = (isActive: boolean) => call(app, 'PATCH', `/api/employees/${dosen.id}/status`, { cookie: staf, json: { isActive } })
  const again = await set(false)
  expect(again.status).toBe(200)
  expect((await again.json()).isActive).toBe(false)
  expect((await (await set(true)).json()).isActive).toBe(true)
})

test('Staf Akademik cannot change status of an account with another role', async () => {
  const stafUser = await createUser({ roles: ['staf_akademik', 'dosen'] })
  const staf = await loginAs(app, stafUser)
  const other = await createUser({ roles: ['staf_akademik', 'dosen'] })
  const refused = await call(app, 'PATCH', `/api/employees/${other.id}/status`, { cookie: staf, json: { isActive: false } })
  expect(refused.status).toBe(403)
  expect((await refused.json()).error).toMatchObject({ code: 'STATUS_ADMIN_ONLY', message: 'Status akun ini diubah oleh Admin Sistem' })
  expect((await (await call(app, 'PATCH', `/api/employees/${stafUser.id}/status`, { cookie: staf, json: { isActive: false } })).json()).error.code).toBe('STATUS_ADMIN_ONLY')
  const admin = await cookieFor(app, 'admin_sistem')
  expect((await call(app, 'PATCH', `/api/employees/${other.id}/status`, { cookie: admin, json: { isActive: false } })).status).toBe(200)
})

test('Staf Akademik switching off a dosen who still supervises is told to replace them on the Magang page', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const hotel = await makePartner()
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId: hotel.id, supervisorId: dosen.id })
  const off = await call(app, 'PATCH', `/api/employees/${dosen.id}/status`, { cookie: staf, json: { isActive: false } })
  expect(off.status).toBe(409)
  expect((await off.json()).error).toEqual({
    code: 'STILL_SUPERVISING', message: 'Ganti dulu dosen pembimbing 1 mahasiswa ini di halaman Magang: Test User.',
    details: { students: [{ nim: '26FBS1001', name: 'Test User' }] },
  })
})

test('Staf Akademik cannot switch off a dosen who also holds a non-staff role, nor reach a non-dosen at all', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const both = await createUser({ roles: ['dosen', 'mahasiswa'] })
  const res = await call(app, 'PATCH', `/api/employees/${both.id}/status`, { cookie: staf, json: { isActive: false } })
  expect(res.status).toBe(403)
  expect((await res.json()).error.code).toBe('STATUS_ADMIN_ONLY')
  const pimpinan = await createUser({ roles: ['pimpinan'] })
  const hidden = await call(app, 'PATCH', `/api/employees/${pimpinan.id}/status`, { cookie: staf, json: { isActive: false } })
  expect(hidden.status).toBe(404)
  expect((await hidden.json()).error.code).toBe('EMPLOYEE_NOT_FOUND')
})

test('losing the Dosen role clears the mata kuliah list', async () => {
  const admin = await cookieFor(app, 'admin_sistem')
  const a = await makeCourse('HK101')
  const user = await createUser({ roles: ['dosen', 'staf_akademik'] })
  await call(app, 'PUT', `/api/employees/${user.id}/courses`, { cookie: admin, json: { courseIds: [a.id] } })
  expect((await call(app, 'PUT', `/api/users/${user.id}/roles`, { cookie: admin, json: { roles: ['staf_akademik'] } })).status).toBe(200)
  const list = await (await call(app, 'GET', '/api/employees', { cookie: admin })).json()
  expect(list.items.find((e: { userId: string }) => e.userId === user.id).courses).toEqual([])
})

test('a taken email or NIP refuses a new employee, a taken email refuses an edit, and the list pages', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  const add = (json: object) => call(app, 'POST', '/api/employees', { cookie, json: { name: 'Budi', roles: ['dosen'], ...json } })
  expect((await add({ email: 'budi@spi.test', employeeNumber: '1987' })).status).toBe(201)
  expect((await (await add({ email: 'BUDI@spi.test' })).json()).error.code).toBe('EMAIL_TAKEN')
  expect((await (await add({ email: 'lain@spi.test', employeeNumber: '1987' })).json()).error.code).toBe('EMPLOYEE_NUMBER_TAKEN')
  const other = await makeDosen()
  expect((await (await call(app, 'PATCH', `/api/employees/${other.id}`, { cookie, json: { email: 'budi@spi.test' } })).json()).error.code).toBe('EMAIL_TAKEN')
  const page = async (n: number) => (await call(app, 'GET', `/api/employees?pageSize=1&page=${n}&sort=name`, { cookie })).json()
  const [one, two] = [await page(1), await page(2)]
  expect(one.total).toBeGreaterThanOrEqual(3)
  expect([one.items.length, two.items.length, two.page]).toEqual([1, 1, 2])
  expect(two.items[0].userId).not.toBe(one.items[0].userId)
})

test('the unique constraints a lost NIP or email race lands on still have the names the service matches', async () => {
  // employees/service.ts mapPgError turns these two into EMPLOYEE_NUMBER_TAKEN and EMAIL_TAKEN; a rename breaks that silently
  const rows = await db.execute<{ conname: string }>(sql`select conname from pg_constraint where contype = 'u' and conname in ('employee_profiles_employeeNumber_unique', 'users_email_unique') order by conname`)
  expect([...rows].map((r) => r.conname)).toEqual(['employee_profiles_employeeNumber_unique', 'users_email_unique'])
})

// SAK-72: a pegawai's temporary password goes by email too, so a corrected email ends one not yet used, from the Pegawai
// page and from Pengguna Ubah; the password the pegawai chose stays
test('correcting a pegawai email ends a temporary password not yet used, from Pegawai and from Pengguna', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  const login = (identifier: string, password: string) => call(app, 'POST', '/api/auth/login', { json: { identifier, password } })
  for (const [n, path] of [['1', 'employees'], ['2', 'users']] as const) {
    const res = await call(app, 'POST', '/api/employees', { cookie, json: { name: `Budi ${n}`, email: `salah${n}@spi.test`, roles: ['dosen'] } })
    const { employee, temporaryPassword } = await res.json()
    const session = (await login(`salah${n}@spi.test`, temporaryPassword)).headers.get('set-cookie')!.split(';')[0]
    const edited = await call(app, 'PATCH', `/api/${path}/${employee.userId}`, { cookie, json: { email: `budi${n}@spi.test` } })
    expect([path, edited.status, edited.status === 200 ? '' : await edited.text()]).toEqual([path, 200, ''])
    expect((await login(`budi${n}@spi.test`, temporaryPassword)).status).toBe(401)
    expect((await call(app, 'GET', '/api/auth/me', { cookie: session })).status).toBe(401)
    const log = firstRow(await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, employee.userId), sql`${auditLogs.action} in ('employee.updated', 'user.updated')`)))
    expect(log.after).toMatchObject({ email: `budi${n}@spi.test`, temporaryPasswordEnded: true })
  }
  const chose = await createUser({ roles: ['dosen'], email: 'pilih@spi.test', password: 'milik-sendiri-1' })
  expect((await call(app, 'PATCH', `/api/employees/${chose.id}`, { cookie, json: { email: 'pilih2@spi.test' } })).status).toBe(200)
  expect((await login('pilih2@spi.test', 'milik-sendiri-1')).status).toBe(200)
})

// SAK-85: the panel knows from the summary whether Staf Akademik may switch the account, counting every role it holds
test('the employee summary says whether the account is dosen only, counting a mahasiswa role it also holds (SAK-85)', async () => {
  const staf = await cookieFor(app, 'staf_akademik')
  const both = await createUser({ roles: ['dosen', 'mahasiswa'] })
  const only = await createUser({ roles: ['dosen'] })
  const items = (await (await call(app, 'GET', '/api/employees', { cookie: staf })).json()).items as { userId: string; dosenOnly: boolean }[]
  const of = async (id: string) => items.find((e) => e.userId === id)?.dosenOnly
  expect([await of(both.id), await of(only.id)]).toEqual([false, true])
})
