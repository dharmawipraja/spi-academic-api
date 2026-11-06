import { expect, test } from 'vitest'
import { asc } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { call, cookieFor, makeCohort, createUser, loginAs, makeDosen, makeStudent, readXlsx, sheetFile, upload } from './helpers.ts'

const app = createApp()

const header = ['NIM', 'Nama', 'Gender', 'Tahun masuk', 'Gelombang', 'Program', 'Jurusan', 'Status pendidikan', 'Sisa tagihan', 'Email', 'No HP', 'Kelas', 'Tempat OJT', 'Dosen pembimbing']
const run = async (rows: (string | number)[][]) => upload(app, '/api/students/import', { cookie: await cookieFor(app), file: await sheetFile([header, ...rows]) })
const errorsOf = async (res: Response) => (await res.json()).error.details.errors

test('rows typed by hand with odd casing and Excel-style amounts import', async () => {
  const res = await run([
    ['26fbs1001', 'Ayu', 'perempuan', 2026, 'GENAP', 'd1', ' FBS ', 'in house', 4500000, '', '', ''],
    ['26FBS1002', 'Budi', 'L', 2026, 'Genap', 'D1', 'FBS', 'On  Board', 'Rp 4.500.000', '', '', ''],
    ['26HK1001', 'Citra', 'Laki-laki', 2025, 'ganjil', 'D2', 'HK', 'Alumni', '', '', '', ''],
  ])
  expect(await res.json()).toEqual({ imported: 3 })
  const rows = await db.select().from(studentProfiles).orderBy(asc(studentProfiles.nim))
  expect(rows.map((r) => [r.nim, r.gender, r.intakeTerm, r.status, r.outstandingBalance])).toEqual([
    ['26FBS1001', 'p', 'genap', 'in_house', 4500000],
    ['26FBS1002', 'l', 'genap', 'on_board', 4500000],
    ['26HK1001', 'l', 'ganjil', 'alumni', 0],
  ])
  expect(rows.every((r) => r.balanceUpdatedAt !== null)).toBe(true)
})

test('bad cells are listed by row and column and nothing is written', async () => {
  let n = 0
  const bad = (over: Partial<Record<string, string | number>>) => {
    const ok: Record<string, string | number> = { NIM: `26FBS10${++n}`, Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Gelombang: 'Ganjil', Program: 'D1', Jurusan: 'FBS', 'Status pendidikan': 'In house', 'Sisa tagihan': 0, Email: '', 'No HP': '', Kelas: '' }
    return header.map((h) => ({ ...ok, ...over })[h]!)
  }
  const res = await run([
    bad({ Gender: 'X' }),
    bad({ Gelombang: 'Musim' }),
    bad({ Program: 'D4' }),
    bad({ Jurusan: 'ABC' }),
    bad({ 'Status pendidikan': 'Lulus' }),
    bad({ 'Sisa tagihan': '4.500.000,50' }),
    bad({ 'Sisa tagihan': '-200' }),
    bad({ 'Sisa tagihan': 'abc' }),
    bad({ NIM: '' }),
    bad({ 'Sisa tagihan': '4500000.50' }),
    bad({ 'Sisa tagihan': 4500000.5 }),
  ])
  expect(res.status).toBe(422)
  const money = 'Sisa tagihan harus angka rupiah, contoh 4500000'
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'Gender', message: 'Gender harus Laki-laki atau Perempuan' },
    { row: 3, column: 'Gelombang', message: 'Gelombang harus Ganjil atau Genap' },
    { row: 4, column: 'Program', message: 'Program harus D1, D2 atau D3' },
    { row: 5, column: 'Jurusan', message: 'Jurusan tidak ditemukan' },
    { row: 6, column: 'Status pendidikan', message: 'Status harus salah satu: In house, Training, On board, Landbase, Alumni, Cuti, Keluar' },
    { row: 7, column: 'Sisa tagihan', message: money },
    { row: 8, column: 'Sisa tagihan', message: money },
    { row: 9, column: 'Sisa tagihan', message: money },
    { row: 10, column: 'NIM', message: 'Wajib diisi' },
    { row: 11, column: 'Sisa tagihan', message: money },
    { row: 12, column: 'Sisa tagihan', message: money },
  ])
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('an existing NIM, a NIM twice in the file, or an unknown kelas is a row error', async () => {
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', email: 'lama@mail.test' })
  const res = await run([
    ['26FBS1001', 'Ayu', 'P', 2026, 'Ganjil', 'D1', 'FBS', 'In house', 0, '', '', ''],
    ['26fbs1002 ', 'Budi', 'L', 2026, 'Ganjil', 'D1', 'FBS', 'In house', 0, '', '', ''],
    ['26FBS1002', 'Citra', 'P', 2026, 'Ganjil', 'D1', 'FBS', 'In house', 0, '', '', ''],
    ['26FBS1003', 'Dewi', 'P', 2026, 'Ganjil', 'D1', 'FBS', 'In house', 0, 'lama@mail.test', '', ''],
    ['26FBS1004', 'Eka', 'P', 2026, 'Ganjil', 'D1', 'FBS', 'In house', 0, '', '', 'Z'],
  ])
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'NIM', message: 'NIM sudah digunakan' },
    { row: 4, column: 'NIM', message: 'NIM 26FBS1002 muncul lebih dari sekali' },
    { row: 5, column: 'Email', message: 'Email sudah digunakan' },
    { row: 6, column: 'Kelas', message: 'Kelas FBS D1 2026 Z tidak ditemukan' },
  ])
})

test('a kelas label places the student in the matching kelas', async () => {
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const res = await run([['26FBS1001', 'Ayu', 'P', 2026, 'Ganjil', 'D1', 'FBS', 'In house', 0, '', '', 'a']])
  expect(await res.json()).toEqual({ imported: 1 })
  const list = await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })
  expect((await list.json()).items[0].cohort).toEqual({ id: kelas.id, name: 'FBS D1 2026 A' })
})

test('the template has the student columns in order', async () => {
  const res = await call(app, 'GET', '/api/students/import-template', { cookie: await cookieFor(app) })
  expect((await readXlsx(res))[0]).toEqual(['NIM', 'Nama', 'Gender', 'Tahun masuk', 'Gelombang', 'Program', 'Jurusan', 'Status pendidikan', 'Sisa tagihan', 'Email', 'No HP', 'Kelas', 'Tempat OJT', 'Dosen pembimbing'])
})

test('imported students cannot log in until an admin resets their password', async () => {
  await run([['26FBS1001', 'Ayu', 'P', 2026, 'Genap', 'D1', 'FBS', 'In house', '', '', '', '']])
  const login = (password: string) => call(app, 'POST', '/api/auth/login', { json: { identifier: '26FBS1001', password } })
  const res = await login('anything-at-all')
  expect(res.status).toBe(401)
  expect((await res.json()).error.code).toBe('INVALID_CREDENTIALS')
  const [row] = await db.select({ userId: studentProfiles.userId }).from(studentProfiles)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const { temporaryPassword } = await (await call(app, 'POST', `/api/users/${row.userId}/reset-password`, { cookie: admin })).json()
  expect((await login(temporaryPassword)).status).toBe(200)
})

test('Tempat OJT and Dosen pembimbing import, the dosen matched by name', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  await makeDosen({ name: 'Ketut Ardana' })
  await makeDosen({ name: 'Ketut Ardana' })
  await makeDosen({ name: 'Nyoman Pensiun', isActive: false })
  await createUser({ name: 'Wayan Staf', roles: ['staf_akademik'] })
  const row = (nim: string, ojt: string, dosen: string) => [nim, 'Ayu', 'P', 2026, 'Genap', 'D1', 'FBS', 'Training', 0, '', '', '', ojt, dosen]
  const bad = await run([row('26FBS1001', 'Hotel Mulia', 'Tidak Ada'), row('26FBS1002', '', 'ketut ardana'), row('26FBS1003', '', 'Wayan Staf'), row('26FBS1004', '', 'Nyoman Pensiun')])
  expect(bad.status).toBe(422)
  expect(await errorsOf(bad)).toEqual([
    { row: 2, column: 'Dosen pembimbing', message: 'Dosen Tidak Ada tidak ditemukan' },
    { row: 3, column: 'Dosen pembimbing', message: 'Ada lebih dari satu dosen bernama ketut ardana; pilih pembimbingnya lewat formulir mahasiswa' },
    { row: 4, column: 'Dosen pembimbing', message: 'Dosen Wayan Staf tidak ditemukan' },
    { row: 5, column: 'Dosen pembimbing', message: 'Dosen Nyoman Pensiun tidak ditemukan' },
  ])
  expect(await (await run([row('26FBS1001', ' Hotel Mulia Bali ', 'i made  sudarma'), row('26FBS1002', '', '')])).json()).toEqual({ imported: 2 })
  const rows = await db.select().from(studentProfiles).orderBy(asc(studentProfiles.nim))
  expect(rows.map((r) => [r.ojtPlace, r.supervisorId])).toEqual([['Hotel Mulia Bali', made.id], [null, null]])
})
