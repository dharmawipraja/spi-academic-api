import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { students } from '../src/modules/students/schema.ts'
import { call, cookieFor, createUser, jurusanId, kelasFor, loginAs, makeStudent, readXlsx, sheetFile, upload } from './helpers.ts'
import type { Level } from '../src/types.ts'
import { defined } from '../src/lib/test-support.ts'

// SAK-63: Alamat is optional for now. One free-text field per student, trimmed, blank is none, at most 500 characters.
const app = createApp()
const TOO_LONG = 'Alamat paling panjang 500 karakter'

const body = async (over: Record<string, unknown> = {}) => {
  const b = { nim: '26FBS1001', name: 'Ayu Lestari', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: await jurusanId('FBS'), phone: '081234567890', ...over }
  return { ...b, cohortId: await kelasFor(b as { jurusanId: string; level: Level; intakeYear: number }) }
}
const addressOf = async (nim: string) => defined((await db.select({ a: students.address }).from(students).where(eq(students.nim, nim)))[0]).a

test('a student is added with or without an address; blank is none', async () => {
  const cookie = await cookieFor(app)
  const without = await call(app, 'POST', '/api/students', { cookie, json: await body() })
  expect(without.status).toBe(201)
  expect(await without.json()).toMatchObject({ address: null })

  const res = await call(app, 'POST', '/api/students', { cookie, json: await body({ nim: '26FBS1002', address: '  Jl. Gatot Subroto 12\nDenpasar  ' }) })
  expect(res.status).toBe(201)
  const s = await res.json()
  expect(s.address).toBe('Jl. Gatot Subroto 12\nDenpasar')
  expect(await (await call(app, 'GET', `/api/students/${s.id}`, { cookie })).json()).toMatchObject({ address: 'Jl. Gatot Subroto 12\nDenpasar' })

  expect((await call(app, 'POST', '/api/students', { cookie, json: await body({ nim: '26FBS1003', address: '   ' }) })).status).toBe(201)
  expect(await addressOf('26FBS1003')).toBeNull()
})

test('an address over 500 characters is refused with its own message', async () => {
  const cookie = await cookieFor(app)
  const res = await call(app, 'POST', '/api/students', { cookie, json: await body({ address: 'x'.repeat(501) }) })
  expect(res.status).toBe(422)
  expect(JSON.stringify(await res.json())).toContain(TOO_LONG)
  expect((await call(app, 'POST', '/api/students', { cookie, json: await body({ address: 'x'.repeat(500) }) })).status).toBe(201)
})

test('Data diri sets, changes and clears the address, and Pimpinan reads it', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  const patch = (json: object) => call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json })

  expect(await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie })).json()).toMatchObject({ address: null })
  expect(await (await patch({ address: 'Jl. Sudirman 1' })).json()).toMatchObject({ address: 'Jl. Sudirman 1' })
  const pimpinan = await cookieFor(app, 'pimpinan')
  expect(await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: pimpinan })).json()).toMatchObject({ address: 'Jl. Sudirman 1' })
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: pimpinan, json: { address: 'Lain' } })).status).toBe(403)

  const long = await patch({ address: 'x'.repeat(501) })
  expect(long.status).toBe(422)
  expect(JSON.stringify(await long.json())).toContain(TOO_LONG)

  expect(await (await patch({ address: ' ' })).json()).toMatchObject({ address: null })
  expect(await addressOf('26FBS1001')).toBeNull()
})

test('Riwayat perubahan shows an address change, and Admin Sistem never sees the address', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { address: 'Jl. Sudirman 1' } })
  const changes = await (await call(app, 'GET', `/api/students/${s.profileId}/changes`, { cookie })).json()
  expect(JSON.stringify(changes)).toContain('"field":"address","from":null,"to":"Jl. Sudirman 1"')

  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const page = await (await call(app, 'GET', `/api/audit-logs?entityId=${s.profileId}`, { cookie: admin })).json()
  expect(page.items.length).toBeGreaterThan(0)
  for (const i of page.items) expect(JSON.stringify(i)).not.toContain('Sudirman')
})

// Every column the import requires, then the blank optional ones, with Alamat last so a file without it is the same minus one
const header = ['NIM', 'Nama', 'Gender', 'Tempat lahir', 'Tanggal lahir', 'Tahun masuk', 'Angkatan', 'Program', 'Jurusan', 'Status perkuliahan', 'No HP', 'NIK', 'Asal', 'Alasan', 'Sejak', 'Email', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'Mulai magang', 'Kembali dari tempat magang', 'Alamat']
const row = (nim: string, address: string) => [nim, 'Ayu', 'P', 'Denpasar', '2005-07-16', 2026, 26, 'D1', 'FBS', 'In house', '081234567890', '', '', '', '', '', '', '', '', '', '', address]
const importRows = async (rows: unknown[][], cols = header) => upload(app, '/api/students/import', { cookie: await cookieFor(app), file: await sheetFile([cols, ...rows] as never) })

test('the import reads an optional Alamat column', async () => {
  const res = await importRows([row('26FBS1001', ' Jl. Kenanga 3 '), row('26FBS1002', '')])
  expect(await res.json()).toMatchObject({ imported: 2 })
  expect(await addressOf('26FBS1001')).toBe('Jl. Kenanga 3')
  expect(await addressOf('26FBS1002')).toBeNull()

  const long = await importRows([row('26FBS1003', 'x'.repeat(501))])
  expect(long.status).toBe(422)
  expect((await long.json()).error.details.errors).toEqual([{ row: 2, column: 'Alamat', message: TOO_LONG }])

  // A file made before the column existed still imports
  const old = await importRows([row('26FBS1004', '').slice(0, -1)], header.slice(0, -1))
  expect(await old.json()).toMatchObject({ imported: 1 })
})

test('the template has Alamat after No HP, and the download after Akun login', async () => {
  const cookie = await cookieFor(app)
  const template = defined((await readXlsx(await call(app, 'GET', '/api/students/import-template', { cookie })))[0])
  expect(template[template.indexOf('No HP') + 1]).toBe('Alamat')

  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1' })
  await db.update(students).set({ address: 'Jl. Kenanga 3' }).where(eq(students.nim, '26FBS1001'))
  const rows = await readXlsx(await call(app, 'GET', '/api/students/export', { cookie }))
  const at = defined(rows[0]).indexOf('Alamat')
  expect(defined(rows[0])[at - 1]).toBe('Akun login')
  expect(defined(rows[1])[at]).toBe('Jl. Kenanga 3')
})
