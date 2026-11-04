import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor, createUser, readXlsx, sheetFile, upload } from './helpers.ts'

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

test('only Admin Sistem manages employees', async () => {
  const cookie = await cookieFor(app, 'staf_akademik')
  expect((await call(app, 'GET', '/api/employees', { cookie })).status).toBe(403)
  expect((await call(app, 'POST', '/api/employees', { cookie, json: { name: 'X', email: 'x@spi.test', roles: ['dosen'] } })).status).toBe(403)
  expect((await upload(app, '/api/employees/import', { cookie, file: await sheetFile([['Nama', 'Email', 'No HP', 'NIP', 'Jabatan', 'Peran']]) })).status).toBe(403)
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
    ['Rina', 'rina@spi.test', null, null, null, 'Rektor'],
    ['Dewi', 'dewi@spi.test', null, '1'.repeat(51), 'x'.repeat(201), 'dosen'],
  ])
  expect((await (await upload(app, '/api/employees/import', { cookie, file: bad })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Peran', message: 'Peran "Mahasiswa" tidak dikenal' },
    { row: 4, column: 'Peran', message: 'Peran "Rektor" tidak dikenal' },
    { row: 5, column: 'NIP', message: 'Isi tidak valid' },
    { row: 5, column: 'Jabatan', message: 'Isi tidak valid' },
  ])
  const ok = await upload(app, '/api/employees/import', { cookie, file: await sheetFile([head, ['Budi', 'budi@spi.test', null, null, 'Dosen Tetap', 'Dosen; staf akademik']]) })
  const [header, row] = await readXlsx(ok)
  expect(header).toEqual(['Nama', 'Email', 'Peran', 'Kata Sandi Sementara'])
  expect(row.slice(0, 3)).toEqual(['Budi', 'budi@spi.test', 'Staf Akademik, Dosen'])
})

test('the employee import rejects a repeated or taken NIP and email', async () => {
  const cookie = await cookieFor(app, 'admin_sistem')
  await createUser({ email: 'taken@spi.test', roles: ['dosen'] })
  const head = ['Nama', 'Email', 'No HP', 'NIP', 'Jabatan', 'Peran']
  const file = await sheetFile([head,
    ['A', 'a@spi.test', null, '1', null, 'dosen'],
    ['B', 'a@spi.test', null, '1', null, 'staf_keuangan'],
    ['C', 'taken@spi.test', null, null, null, 'pimpinan'],
  ])
  expect((await (await upload(app, '/api/employees/import', { cookie, file })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Email', message: 'Email a@spi.test muncul lebih dari sekali' },
    { row: 3, column: 'NIP', message: 'NIP 1 muncul lebih dari sekali' },
    { row: 4, column: 'Email', message: 'Email sudah digunakan' },
  ])
})
