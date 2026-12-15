import { expect, test } from 'vitest'
import { asc, eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { latestMagang } from '../src/modules/magang/schema.ts'
import { currentPeriods, studentProfiles, students } from '../src/modules/students/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { call, cookieFor, makeCohort, createUser, loginAs, makeDosen, makePartner, makeStudent, ownerDb, profileOf, readXlsx, sheetFile, upload } from './helpers.ts'
import { fakeKasir, fakeKasirClient } from './fake-kasir.ts'
import { checkData } from '../src/db/invariants.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

// Columns are found by header, not position: NIK sits last here so the rows below can leave it out. Total bayar and
// Sudah dibayar are extra columns, which the import ignores (as any column it doesn't know).
const header = ['NIM', 'Nama', 'Gender', 'Tahun masuk', 'Angkatan', 'Program', 'Jurusan', 'Status perkuliahan', 'Total bayar', 'Sudah dibayar', 'Email', 'No HP', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'NIK', 'Alasan', 'Sejak', 'Asal', 'Mulai magang', 'Kembali dari tempat magang', 'Tempat lahir', 'Tanggal lahir', 'Gelombang masuk']
type Row = (string | number | Date)[]
const at = (h: string) => header.indexOf(h)
// Angkatan, No HP and the birth place and date are required: a row that leaves one blank gets a valid value here, so each test spells out only the
// cells it is about
const filled = (rows: Row[]): Row[] => rows.map((row) => {
  const out = [...row]
  for (const [h, v] of [['Angkatan', 26], ['No HP', '081234567890'], ['Tempat lahir', 'Denpasar'], ['Tanggal lahir', '2005-07-16']] as const) if (out[at(h)] === undefined || out[at(h)] === '') out[at(h)] = v
  return out.map((v) => v ?? '')
})
const run = async (rows: Row[]) => upload(app, '/api/students/import', { cookie: await cookieFor(app), file: await sheetFile([header, ...filled(rows)]) })
const errorsOf = async (res: Response) => (await res.json()).error.details.errors

test('rows typed by hand with odd casing import', async () => {
  const res = await run([
    ['26fbs1001', 'Ayu', 'perempuan', 2026, 26, 'd1', ' FBS ', 'in house', 20000000, 15500000, '', '', ''],
    ['26FBS1002', 'Budi', 'L', 2026, ' 26 ', 'D1', 'FBS', 'Keluar', 'Rp 20.000.000', 'Rp 15.500.000', '', '', '', '', '', '', ' Pindah kampus ', '2026-08-01'],
    ['26HK1001', 'Citra', 'Laki-laki', 2025, '', 'D2', 'HK', 'Cuti', '', '', '', '', '', '', '', '', 'Sakit', ''],
  ])
  expect(await res.json()).toMatchObject({ imported: 3 })
  const rows = (await db.select().from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).orderBy(asc(students.nim)))
    .map((r) => ({ ...r.students, ...r.student_profiles, status: r.current_periods.status, statusReason: r.current_periods.reason, statusSince: r.current_periods.since }))
  expect(rows.map((r) => [r.nim, r.gender, r.angkatan, r.status])).toEqual([
    ['26FBS1001', 'p', 26, 'in_house'],
    ['26FBS1002', 'l', 26, 'keluar'],
    ['26HK1001', 'l', 26, 'cuti'],
  ])
  // The reason and the day come from the sheet; a blank Sejak stays empty
  expect(rows.map((r) => [r.statusReason, r.statusSince])).toEqual([[null, null], ['Pindah kampus', '2026-08-01'], ['Sakit', null]])
})

test('Angkatan and No HP are required in every row; Kelas may stay empty', async () => {
  const row = header.map((h) => ({ NIM: '26FBS1001', Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Program: 'D1', Jurusan: 'FBS', 'Status perkuliahan': 'In house', 'Tempat lahir': 'Denpasar', 'Tanggal lahir': '2005-07-16' })[h as 'NIM'] ?? '')
  const res = await upload(app, '/api/students/import', { cookie: await cookieFor(app), file: await sheetFile([header, row]) })
  expect(res.status).toBe(422)
  expect(await errorsOf(res)).toEqual([
    // A number cell says what it wants, as a blank Tahun masuk does
    { row: 2, column: 'Angkatan', message: 'Angkatan harus angka 1-999, contoh 25' },
    { row: 2, column: 'No HP', message: 'Wajib diisi' },
  ])
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('Tempat lahir and Tanggal lahir are required, stored, and checked', async () => {
  const send = async (cells: Record<string, string | Date>) => {
    const row = header.map((h) => ({ NIM: '26FBS1001', Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Angkatan: 26, Program: 'D1', Jurusan: 'FBS', 'Status perkuliahan': 'In house', 'No HP': '081234567890', ...cells })[h as 'NIM'] ?? '')
    return upload(app, '/api/students/import', { cookie: await cookieFor(app), file: await sheetFile([header, row]) })
  }
  const blank = await send({})
  expect(blank.status).toBe(422)
  expect(await errorsOf(blank)).toEqual([
    { row: 2, column: 'Tempat lahir', message: 'Wajib diisi' },
    { row: 2, column: 'Tanggal lahir', message: 'Wajib diisi' },
  ])
  const tomorrow = new Date(Date.now() + 24 * 3600_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Makassar' })
  expect(await errorsOf(await send({ 'Tempat lahir': 'Denpasar', 'Tanggal lahir': tomorrow }))).toMatchObject([{ row: 2, column: 'Tanggal lahir', message: 'Tanggal lahir tidak boleh melewati hari ini.' }])
  expect(await errorsOf(await send({ 'Tempat lahir': 'Denpasar', 'Tanggal lahir': '16/07/2005' }))).toMatchObject([{ row: 2, column: 'Tanggal lahir' }])
  expect(await db.select().from(students)).toEqual([])
  // An Excel date cell is read as the day, as Sejak's is
  expect(await (await send({ 'Tempat lahir': ' Singaraja ', 'Tanggal lahir': new Date('2005-07-16T00:00:00Z') })).json()).toMatchObject({ imported: 1 })
  expect(await db.select({ p: students.birthPlace, d: students.birthDate }).from(students)).toEqual([{ p: 'Singaraja', d: '2005-07-16' }])
})

test('bad cells are listed by row and column and nothing is written', async () => {
  let n = 0
  const bad = (over: Partial<Record<string, string | number>>) => {
    const ok: Record<string, string | number> = { NIM: `26FBS10${++n}`, Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Angkatan: 26, Program: 'D1', Jurusan: 'FBS', 'Status perkuliahan': 'In house', 'Total bayar': 0, 'Sudah dibayar': 0, Email: '', 'No HP': '', Kelas: '', 'Tempat magang': '', 'Dosen pembimbing': '', NIK: '' }
    return header.map((h) => ({ ...ok, ...over })[h]!)
  }
  const res = await run([
    bad({ Gender: 'X' }),
    bad({ Angkatan: 'dua enam', NIK: '517101450107' }),
    bad({ Program: 'D4' }),
    bad({ Jurusan: 'ABC' }),
    bad({ 'Status perkuliahan': 'Alumni' }),
    bad({ 'Status perkuliahan': 'Lulus' }),
    bad({ NIM: '' }),
    bad({ Gender: 'constructor' }), // a name every plain object has
  ])
  expect(res.status).toBe(422)
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'Gender', message: 'Gender harus Laki-laki atau Perempuan' },
    { row: 3, column: 'NIK', message: 'NIK harus 16 angka' },
    { row: 3, column: 'Angkatan', message: 'Angkatan harus angka 1-999, contoh 25' },
    { row: 4, column: 'Program', message: 'Program harus D1, D2 atau D3' },
    { row: 5, column: 'Jurusan', message: 'Jurusan ABC tidak ditemukan. Pakai kode jurusan seperti di halaman Jurusan, lalu impor lagi.' },
    { row: 6, column: 'Status perkuliahan', message: 'Status harus salah satu: In house, Magang, Cuti, Keluar' },
    { row: 7, column: 'Status perkuliahan', message: 'Status harus salah satu: In house, Magang, Cuti, Keluar' },
    { row: 8, column: 'NIM', message: 'Wajib diisi' },
    { row: 9, column: 'Gender', message: 'Gender harus Laki-laki atau Perempuan' },
  ])
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('an existing NIM, a NIM twice in the file, or an unknown kelas is a row error', async () => {
  await makeStudent({ nim: '26FBS1001', jurusan: 'FBS', level: 'd1', email: 'lama@mail.test' })
  const res = await run([
    ['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', ''],
    ['26fbs1002 ', 'Budi', 'L', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', ''],
    ['26FBS1002', 'Citra', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', ''],
    ['26FBS1003', 'Dewi', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, 'lama@mail.test', '', ''],
    ['26FBS1004', 'Eka', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', 'Z'],
  ])
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'NIM', message: 'NIM ini sudah dipakai Test User. Untuk program berikutnya, gunakan Lanjut program.' },
    { row: 4, column: 'NIM', message: 'NIM 26FBS1002 muncul lebih dari sekali' },
    { row: 5, column: 'Email', message: 'Email sudah digunakan' },
    { row: 6, column: 'Kelas', message: 'Kelas Z tidak ditemukan. Buat kelasnya di halaman Kelas, atau kosongkan kolom Kelas, lalu impor lagi.' },
  ])
})

test('a kelas code places the student in that kelas, when it is a kelas of the row\'s jurusan and intake', async () => {
  // Made as a D2 kelas: a kelas mixes programs, so a D1 row still goes in
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, code: 'FBS1-26A' })
  await makeCohort({ jurusan: 'FBS', intakeYear: 2025, code: 'FBS 25' })
  expect(await errorsOf(await run([['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', ' fbs 25 ']]))).toEqual([
    { row: 2, column: 'Kelas', message: 'Kelas FBS 25 adalah kelas FBS 2025 Reguler, tidak cocok dengan Jurusan, Tahun masuk atau Gelombang masuk di baris ini.' },
  ])
  const res = await run([['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', 'fbs1-26a']])
  expect(await res.json()).toMatchObject({ imported: 1 })
  const list = await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })
  expect((await list.json()).items[0].cohort).toEqual({ id: kelas.id, name: 'FBS1-26A' })
})

test('the template has no payment columns', async () => {
  const res = await call(app, 'GET', '/api/students/import-template', { cookie: await cookieFor(app) })
  expect((await readXlsx(res))[0]).toEqual(['NIM', 'NIK', 'Nama', 'Gender', 'Tempat lahir', 'Tanggal lahir', 'Tahun masuk', 'Gelombang masuk', 'Angkatan', 'Program', 'Jurusan', 'Asal', 'Status perkuliahan', 'Alasan', 'Sejak', 'Email', 'No HP', 'Alamat', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'Mulai magang', 'Kembali dari tempat magang'])
})

test('extra columns, such as Total bayar and Sudah dibayar, are ignored', async () => {
  const res = await run([['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 20000000, 'Rp 15.500.000'], ['26FBS1002', 'Budi', 'L', 2026, '', 'D1', 'FBS', 'In house', 'abc', -200]])
  expect(await res.json()).toMatchObject({ imported: 2 })
  expect((await db.select().from(students)).map((r) => [r.totalFee, r.paidAmount, r.balanceUpdatedAt])).toEqual([[null, null, null], [null, null, null]])
})

const kasirRow = (nim: string) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house']
const account = (nim: string, totalFee: number, paidAmount: number) => ({ nim, name: `Nama ${nim}`, totalFee, paidAmount })

test('the check warns about NIMs kasir doesn\'t know', async () => {
  fakeKasir.configured = true
  // An account with a negative amount is not used, so that NIM is listed like a missing one
  fakeKasir.accounts = [account('26FBS1001', 1000, 600), account('26FBS1003', 1000, -500), account('26FBS1004', -1000, 500)]
  const cookie = await cookieFor(app)
  const send = async (query = '') => upload(app, `/api/students/import${query}`, { cookie, file: await sheetFile([header, ...filled([kasirRow('26FBS1001'), kasirRow('26fbs1002'), kasirRow('26FBS1003'), kasirRow('26FBS1004')])]) })
  const warnings = ['NIM 26FBS1002 belum ada di kasir; data pembayarannya belum bisa ditampilkan', 'NIM 26FBS1003 belum ada di kasir; data pembayarannya belum bisa ditampilkan', 'NIM 26FBS1004 belum ada di kasir; data pembayarannya belum bisa ditampilkan']
  expect(await (await send('?dryRun=1')).json()).toEqual({ imported: 4, preview: ['26FBS1001 · Ayu', '26FBS1002 · Ayu', '26FBS1003 · Ayu', '26FBS1004 · Ayu'], warnings })
  expect(await db.select().from(studentProfiles)).toEqual([])
  // Kasir is asked once per upload, not once per row
  expect(fakeKasir.calls).toBe(1)
  // The warnings don't stop the import
  expect(await (await send()).json()).toEqual({ imported: 4, warnings })
  expect((await db.select().from(students).orderBy(asc(students.nim))).map((r) => [r.nim, r.totalFee, r.paidAmount])).toEqual([['26FBS1001', 1000, 600], ['26FBS1002', null, null], ['26FBS1003', null, null], ['26FBS1004', null, null]])
})

test('the check says when kasir can\'t be reached', async () => {
  fakeKasir.configured = true
  fakeKasir.down = true
  const res = await upload(app, '/api/students/import?dryRun=1', { cookie: await cookieFor(app), file: await sheetFile([header, ...filled([kasirRow('26FBS1001'), kasirRow('26FBS1002')])]) })
  expect(await res.json()).toEqual({ imported: 2, preview: ['26FBS1001 · Ayu', '26FBS1002 · Ayu'], warnings: ['Kasir tidak bisa dihubungi, jadi NIM belum dicek ke kasir'] })
})

test('imported students get kasir\'s figures', async () => {
  fakeKasir.configured = true
  // Kasir's total of 0 is a total not set yet
  fakeKasir.accounts = [account('26FBS1001', 20000000, 15500000), account('26FBS1002', 0, 300)]
  // Every NIM is in kasir, so there is no warnings key
  expect(await (await run([kasirRow('26FBS1001'), kasirRow('26FBS1002')])).json()).toEqual({ imported: 2 })
  const rows = await db.select().from(students).orderBy(asc(students.nim))
  expect(rows.map((r) => [r.nim, r.totalFee, r.paidAmount, r.outstandingBalance])).toEqual([['26FBS1001', 20000000, 15500000, 4500000], ['26FBS1002', null, 300, null]])
  expect(rows.every((r) => r.balanceUpdatedAt !== null)).toBe(true)
})

test('a NIK imports as typed, all 16 digits', async () => {
  const row = (nim: string, nik: string) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', '', '', '', '', '', '', '', nik]
  expect(await (await run([row('26FBS1001', '5171014501079876'), row('26FBS1002', '')])).json()).toMatchObject({ imported: 2 })
  const rows = await db.select().from(students).orderBy(asc(students.nim))
  expect(rows.map((r) => r.nik)).toEqual(['5171014501079876', null])
})

test('imported students cannot log in until Aktifkan akun login emails them a password; Admin Sistem cannot hand one out (SAK-22)', async () => {
  await run([['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', '', '', '', '', '']])
  const login = (password: string) => call(app, 'POST', '/api/auth/login', { json: { identifier: '26FBS1001', password } })
  const res = await login('anything-at-all')
  expect(res.status).toBe(401)
  expect((await res.json()).error.code).toBe('INVALID_CREDENTIALS')
  const row = firstRow(await db.select({ userId: students.userId }).from(students))
  // The account itself is active and waits for a first password change; only the unknown password keeps them out
  expect(await db.select({ active: users.isActive, mustChange: users.mustChangePassword }).from(users).where(eq(users.id, row.userId))).toEqual([{ active: true, mustChange: true }])
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const reset = await call(app, 'POST', `/api/users/${row.userId}/reset-password`, { cookie: admin })
  expect(reset.status).toBe(409)
  expect((await reset.json()).error.code).toBe('STUDENT_PASSWORD_BY_EMAIL')
})

test('Tempat magang and Dosen pembimbing import, the partner and the dosen matched by name', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  await makeDosen({ name: 'Ketut Ardana' })
  await makeDosen({ name: 'Ketut Ardana' })
  await makeDosen({ name: 'Nyoman Pensiun', isActive: false })
  await createUser({ name: 'Wayan Staf', roles: ['staf_akademik'] })
  const row = (nim: string, ojt: string, dosen: string) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'Training', 0, 0, '', '', '', ojt, dosen]
  const mulia = await makePartner('Hotel Mulia Bali')
  const bad = await run([
    row('26FBS1001', '', 'Tidak Ada'), row('26FBS1002', '', 'ketut ardana'), row('26FBS1003', '', 'Wayan Staf'), row('26FBS1004', '', 'Nyoman Pensiun'),
    row('26FBS1005', 'Hotel Tidak Ada', ''),
  ])
  expect(bad.status).toBe(422)
  expect(await errorsOf(bad)).toEqual([
    { row: 2, column: 'Dosen pembimbing', message: 'Tidak ada dosen bernama Tidak Ada di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.' },
    // Only Admin Sistem edits the Pegawai page, so Staf Akademik is told to ask (ruling R17)
    { row: 3, column: 'Dosen pembimbing', message: 'Ada dua dosen bernama ketut ardana. Minta Admin Sistem mengubah nama salah satunya di halaman Pegawai, lalu impor lagi.' },
    { row: 4, column: 'Dosen pembimbing', message: 'Tidak ada dosen bernama Wayan Staf di halaman Pegawai. Tulis namanya sama persis, lalu impor lagi.' },
    { row: 5, column: 'Dosen pembimbing', message: 'Dosen Nyoman Pensiun tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen pembimbing lain di file, lalu impor lagi.' },
    { row: 6, column: 'Tempat magang', message: 'Mitra Hotel Tidak Ada belum ada. Tambahkan di halaman Mitra dulu, tulis namanya sama persis.' },
  ])
  // Training starts with a place and a pembimbing; the other statuses may have neither
  const half = await run([row('26FBS1001', 'Hotel Mulia Bali', ''), row('26FBS1002', '', 'I Made Sudarma'), row('26FBS1003', '', '')])
  expect(await errorsOf(half)).toEqual([2, 3, 4].map((r) => ({ row: r, column: 'Status perkuliahan', message: 'Status Magang perlu Tempat magang dan Dosen pembimbing. Isi keduanya, lalu impor lagi.' })))
  const inHouse = ['26FBS1002', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', '', '', '']
  expect(await (await run([row('26FBS1001', ' hotel mulia  bali ', 'i made  sudarma'), inHouse])).json()).toMatchObject({ imported: 2 })
  const rows = await db.select({ ojtPartnerId: latestMagang.partnerId, supervisorId: latestMagang.supervisorId }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).orderBy(asc(students.nim))
  expect(rows.map((r) => [r.ojtPartnerId, r.supervisorId])).toEqual([[mulia.id, made.id], [null, null]])
  // The Training row's magang: its Mulai is the row's Sejak, unknown here because Sejak is empty
  expect([...(await ownerDb.execute(sql`select pl.started_on, m.ended_as, m.supervisor_id, pl.partner_id, m.from_import from magang m join magang_places pl on pl.magang_id = m.id`))])
    .toEqual([{ started_on: null, ended_as: null, supervisor_id: made.id, partner_id: mulia.id, from_import: true }])
})

test('Cuti and Keluar rows need their Alasan, and Sejak must be a date', async () => {
  const row = (nim: string, status: string, alasan: string, sejak: string) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', status, 0, 0, '', '', '', '', '', '', alasan, sejak]
  const res = await run([row('26FBS1001', 'Keluar', '', ''), row('26FBS1002', 'Cuti', '', '2026-08-01'), row('26FBS1003', 'In house', '', '01/08/2026'), row('26FBS1004', 'Keluar', 'Pindah', '2026-02-30')])
  expect(res.status).toBe(422)
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'Alasan', message: 'Alasan wajib diisi untuk status Cuti dan Keluar' },
    { row: 3, column: 'Alasan', message: 'Alasan wajib diisi untuk status Cuti dan Keluar' },
    { row: 4, column: 'Sejak', message: 'Tanggal ditulis TTTT-BB-HH, contoh 2026-08-01' },
    { row: 5, column: 'Sejak', message: 'Tanggal ditulis TTTT-BB-HH, contoh 2026-08-01' },
  ])
  expect(await db.select().from(studentProfiles)).toEqual([])
  // A reason typed for a status that has none is dropped
  expect(await (await run([row('26FBS1001', 'In house', 'Tidak perlu', '2026-08-01')])).json()).toMatchObject({ imported: 1 })
  expect(await profileOf(defined((await db.select().from(studentProfiles))[0]).id)).toMatchObject({ statusReason: null, statusSince: '2026-08-01' })
})

test('a dry run checks every row and says who would go in, writing nothing', async () => {
  const cookie = await cookieFor(app)
  const row = (nim: string, gender = 'P') => [nim, 'Ayu', gender, 2026, '', 'D1', 'FBS', 'In house', '', '', '', '', '']
  const send = async (rows: Row[], query = '') => upload(app, `/api/students/import${query}`, { cookie, file: await sheetFile([header, ...filled(rows)]) })
  const dry = await send([row('26FBS1001'), row('26FBS1002')], '?dryRun=1')
  expect(dry.status).toBe(200)
  expect(await dry.json()).toMatchObject({ imported: 2, preview: ['26FBS1001 · Ayu', '26FBS1002 · Ayu'] })
  expect(await db.select().from(studentProfiles)).toEqual([])
  // The same checks as the real run
  const bad = await send([row('26FBS1001', 'X')], '?dryRun=1')
  expect(bad.status).toBe(422)
  expect(await errorsOf(bad)).toMatchObject([{ row: 2, column: 'Gender' }])
  // Only dryRun=1 is a dry run; anything else is refused rather than run for real by accident
  expect((await send([row('26FBS1001')], '?dryRun=true')).status).toBe(422)
  expect(await db.select().from(studentProfiles)).toEqual([])
  expect(await (await send([row('26FBS1001'), row('26FBS1002')])).json()).toMatchObject({ imported: 2 })
  expect(await db.select().from(studentProfiles)).toHaveLength(2)
})

test('a Sejak that Excel made a date cell imports; a NIK that Excel made a number is refused', async () => {
  const row = (nim: string, nik: string | number, sejak: string | Date) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'Keluar', '', '', '', '', '', '', '', nik, 'Pindah', sejak]
  expect(await (await run([row('26FBS1001', '', new Date('2026-08-01T00:00:00Z'))])).json()).toMatchObject({ imported: 1 })
  expect(defined(await profileOf(defined((await db.select().from(studentProfiles))[0]).id)).statusSince).toBe('2026-08-01')
  // Excel keeps 15 digits of a number, so the 16th is already gone by the time the file is saved
  const res = await run([row('26FBS1002', 5171014501070001, '')])
  expect(res.status).toBe(422)
  expect(await errorsOf(res)).toEqual([{ row: 2, column: 'NIK', message: expect.stringContaining('Ubah format kolom menjadi Teks') }])
})

test('a NIK another student already has, or one that is twice in the file, is a row error', async () => {
  const old = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1' })
  await db.update(students).set({ nik: '5171014501070001' }).where(eq(students.id, old.studentId))
  const row = (nim: string, nik: string) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', '', '', '', '', '', '', '', nik]
  const res = await run([row('26FBS1001', '5171014501070001'), row('26FBS1002', '5171014501070002'), row('26FBS1003', '5171014501070002')])
  expect(res.status).toBe(422)
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'NIK', message: 'NIK ini sudah dipakai Test User. Untuk program berikutnya, gunakan Lanjut program.' },
    { row: 4, column: 'NIK', message: 'NIK 5171014501070002 muncul lebih dari sekali' },
  ])
  expect(await db.select().from(studentProfiles)).toHaveLength(1)
})

test('a bad NIM, email or NIK typed twice gets only its format error, not a repeat error as well', async () => {
  const row = (nim: string, email: string, nik: string) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', '', '', email, '', '', '', '', nik]
  const res = await run([row('2', 'bukan-email', '123'), row('2', 'bukan-email', '123')])
  expect(res.status).toBe(422)
  expect((await errorsOf(res)).filter((e: { message: string }) => e.message.includes('lebih dari sekali'))).toEqual([])
})

test('import refuses an existing NIM with the Lanjut program hint, and reads Asal', async () => {
  const old = await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd1', name: 'Dewi Lama' })
  const row = (nim: string, level: string, asal: string) => header.map((h) => ({ NIM: nim, Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Program: level, Jurusan: 'FBS', 'Status perkuliahan': 'In house', Asal: asal })[h as 'NIM'] ?? '')
  const res = await run([row('25FBS1001', 'D1', '')])
  expect(res.status).toBe(422)
  const [first] = await errorsOf(res)
  expect(first.message).toContain('gunakan Lanjut program')
  expect(first.message).toContain('Dewi Lama')
  expect(old.profileId).toBeTruthy()

  const bad = await run([row('26FBS1001', 'D1', 'Lanjut dari D2')])
  expect(await errorsOf(bad)).toEqual([{ row: 2, column: 'Asal', message: 'Asal harus program di bawah Program' }])
  const ok = await run([row('26FBS1002', 'D2', 'Lanjut dari D1'), row('26FBS1003', 'D2', 'Baru'), row('26FBS1004', 'D2', '')])
  expect(await ok.json()).toMatchObject({ imported: 3 })
  const got = await db.select({ nim: students.nim, from: studentProfiles.cameFromLevel }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId)).orderBy(asc(students.nim))
  expect(got.filter((g) => g.nim.startsWith('26')).map((g) => g.from)).toEqual(['d1', null, null])
})

// A row by header name, so the test names only the cells it is about
const named = (cells: Record<string, string | number>): Row => header.map((h) => cells[h] ?? '')
const inHouseRow = (nim: string, cells: Record<string, string | number> = {}) => named({ NIM: nim, Nama: 'Ayu', Gender: 'P', 'Tahun masuk': 2026, Program: 'D1', Jurusan: 'FBS', 'Status perkuliahan': 'In house', ...cells })

test('import creates a kembali magang for an In house row with Kembali dari tempat magang', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const mulia = await makePartner('Hotel Mulia Bali')
  const res = await run([
    inHouseRow('26FBS1001', { 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', 'Kembali dari tempat magang': '2026-10-20' }),
    inHouseRow('26FBS1002', { 'Status perkuliahan': 'Training', 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', Sejak: '2026-08-01' }),
  ])
  expect(await res.json()).toMatchObject({ imported: 2 })
  expect([...(await ownerDb.execute(sql`select s.nim, cp.status as study_status, cp.since as status_since, pl.started_on, m.ended_on, m.ended_as, m.supervisor_id, pl.partner_id
    from magang m join magang_places pl on pl.magang_id = m.id join student_profiles p on p.id = m.student_profile_id join current_periods cp on cp.student_profile_id = p.id
    join students s on s.id = p.student_id order by s.nim`))])
    .toEqual([
      { nim: '26FBS1001', study_status: 'in_house', status_since: '2026-10-20', started_on: null, ended_on: '2026-10-20', ended_as: 'kembali', supervisor_id: made.id, partner_id: mulia.id },
      { nim: '26FBS1002', study_status: 'training', status_since: '2026-08-01', started_on: '2026-08-01', ended_on: null, ended_as: null, supervisor_id: made.id, partner_id: mulia.id },
    ])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

// The row's one period is the In house its end (Kembali) began: there is no Training period before it to go back to
test('an imported row back from magang offers no Urungkan kembali, and the undo skips it', async () => {
  await makeDosen({ name: 'I Made Sudarma' })
  await makePartner('Hotel Mulia Bali')
  expect(await (await run([inHouseRow('26FBS1001', { 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', 'Kembali dari tempat magang': '2026-10-20' })])).json()).toMatchObject({ imported: 1 })
  const { id } = firstRow(await db.select({ id: studentProfiles.id }).from(studentProfiles))
  const cookie = await cookieFor(app)
  expect((await (await call(app, 'GET', `/api/students/${id}/history`, { cookie })).json()).magangUndo).toBeNull()
  const res = await call(app, 'POST', '/api/magang/undo', { cookie, json: { ids: [id], step: 'kembali' } })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ changed: 0, skipped: [{ id, reason: 'LANGKAH_BERUBAH' }] })
})

test('import refuses placement on an In house row without Kembali dari tempat magang', async () => {
  await makeDosen({ name: 'I Made Sudarma' })
  await makePartner('Hotel Mulia Bali')
  const res = await run([
    inHouseRow('26FBS1001', { 'Tempat magang': 'Hotel Mulia Bali' }),
    inHouseRow('26FBS1002', { 'Dosen pembimbing': 'I Made Sudarma' }),
    inHouseRow('26FBS1003', { 'Status perkuliahan': 'Cuti', Alasan: 'Sakit', 'Kembali dari tempat magang': '2026-10-20' }),
    inHouseRow('26FBS1004', { 'Kembali dari tempat magang': '2026-10-20' }),
    inHouseRow('26FBS1005', { 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', 'Kembali dari tempat magang': '2026-10-20', Sejak: '2026-10-01' }),
  ])
  expect(res.status).toBe(422)
  const placement = (what: string) => `In house dengan ${what} perlu tanggal Kembali dari tempat magang. Isi tanggalnya, atau kosongkan Tempat magang dan Dosen pembimbing.`
  expect(await errorsOf(res)).toEqual([
    { row: 2, column: 'Status perkuliahan', message: placement('Tempat magang') },
    // A row with only a Dosen pembimbing is told so, not that it has a Tempat magang
    { row: 3, column: 'Status perkuliahan', message: placement('Dosen pembimbing') },
    { row: 4, column: 'Kembali dari tempat magang', message: 'Kembali dari tempat magang hanya untuk status In house. Kosongkan tanggalnya, atau ubah statusnya.' },
    { row: 5, column: 'Kembali dari tempat magang', message: 'Kembali dari tempat magang perlu Tempat magang dan Dosen pembimbing. Isi keduanya, lalu impor lagi.' },
    { row: 6, column: 'Sejak', message: 'Sejak harus sama dengan Kembali dari tempat magang, atau dikosongkan.' },
  ])
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('import refuses a Training row whose Mulai magang and Sejak differ (dry run and real)', async () => {
  await makeDosen({ name: 'I Made Sudarma' })
  await makePartner('Hotel Mulia Bali')
  const rows = [inHouseRow('26FBS1001', { 'Status perkuliahan': 'Training', 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', 'Mulai magang': '2026-08-01', Sejak: '2026-08-02' })]
  for (const dry of [true, false]) {
    const res = await upload(app, `/api/students/import${dry ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file: await sheetFile([header, ...filled(rows)]) })
    expect(res.status).toBe(422)
    expect(await errorsOf(res)).toEqual([{ row: 2, column: 'Sejak', message: 'Sejak harus sama dengan Mulai magang, atau dikosongkan.' }])
  }
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('import takes Mulai magang for a Training row and sets Sejak to it', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  await makePartner('Hotel Mulia Bali')
  const place = { 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma' }
  const res = await run([
    inHouseRow('26FBS1001', { 'Status perkuliahan': 'Training', ...place, 'Mulai magang': '2026-08-01' }),
    inHouseRow('26FBS1002', { 'Status perkuliahan': 'Training', ...place, 'Mulai magang': '2026-08-03', Sejak: '2026-08-03' }),
    inHouseRow('26FBS1003', { 'Status perkuliahan': 'Training', ...place, Sejak: '2026-08-05' }),
    inHouseRow('26FBS1004', { 'Status perkuliahan': 'Training', ...place }),
  ])
  expect(await res.json()).toMatchObject({ imported: 4 })
  expect([...(await ownerDb.execute(sql`select s.nim, cp.since as status_since, pl.started_on, m.supervisor_id from magang m join magang_places pl on pl.magang_id = m.id
    join student_profiles p on p.id = m.student_profile_id join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id order by s.nim`))]).toEqual([
    { nim: '26FBS1001', status_since: '2026-08-01', started_on: '2026-08-01', supervisor_id: made.id },
    { nim: '26FBS1002', status_since: '2026-08-03', started_on: '2026-08-03', supervisor_id: made.id },
    { nim: '26FBS1003', status_since: '2026-08-05', started_on: '2026-08-05', supervisor_id: made.id },
    { nim: '26FBS1004', status_since: null, started_on: null, supervisor_id: made.id },
  ])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('import of a row back from the tempat magang takes an optional Mulai on or before its Kembali', async () => {
  await makeDosen({ name: 'I Made Sudarma' })
  await makePartner('Hotel Mulia Bali')
  const back = { 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', 'Kembali dari tempat magang': '2026-10-20' }
  const rows = filled([
    inHouseRow('26FBS1001', { ...back, 'Mulai magang': '2026-10-21' }),
    inHouseRow('26FBS1002', { 'Mulai magang': '2026-08-01' }),
    inHouseRow('26FBS1003', { 'Status perkuliahan': 'Cuti', Alasan: 'Sakit', 'Mulai magang': '2026-08-01' }),
  ])
  // The check staff run first answers what the import itself would
  for (const dry of [true, false]) {
    const bad = await upload(app, `/api/students/import${dry ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file: await sheetFile([header, ...rows]) })
    expect(bad.status).toBe(422)
    expect(await errorsOf(bad)).toEqual([
      { row: 2, column: 'Mulai magang', message: 'Mulai magang tidak boleh setelah Kembali dari tempat magang. Periksa kedua tanggalnya, lalu impor lagi.' },
      { row: 3, column: 'Mulai magang', message: 'Mulai magang hanya untuk status Magang, atau In house yang sudah kembali (isi juga Kembali dari tempat magang).' },
      { row: 4, column: 'Mulai magang', message: 'Mulai magang hanya untuk status Magang, atau In house yang sudah kembali (isi juga Kembali dari tempat magang).' },
    ])
  }
  expect(await db.select().from(studentProfiles)).toEqual([])
  const ok = await run([inHouseRow('26FBS1001', { ...back, 'Mulai magang': '2026-08-01' }), inHouseRow('26FBS1002', { ...back, 'Mulai magang': '2026-10-20' })])
  expect(await ok.json()).toMatchObject({ imported: 2 })
  expect([...(await ownerDb.execute(sql`select s.nim, pl.started_on, m.ended_on from magang m join magang_places pl on pl.magang_id = m.id join student_profiles p on p.id = m.student_profile_id join students s on s.id = p.student_id order by s.nim`))])
    .toEqual([{ nim: '26FBS1001', started_on: '2026-08-01', ended_on: '2026-10-20' }, { nim: '26FBS1002', started_on: '2026-10-20', ended_on: '2026-10-20' }])
})

// S-1: a Cuti or Keluar row's place and dosen used to vanish without a word; now the row is refused, before its names are looked up
test('a Cuti row with a Tempat magang is refused, not dropped', async () => {
  await makeDosen({ name: 'I Made Sudarma' })
  await makePartner('Hotel Mulia Bali')
  const s1 = 'Tempat magang hanya untuk status Magang, atau In house yang sudah kembali.'
  const rows = [
    inHouseRow('26FBS1001', { 'Status perkuliahan': 'Cuti', Alasan: 'Sakit', 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma' }),
    inHouseRow('26FBS1002', { 'Status perkuliahan': 'Keluar', Alasan: 'Pindah', 'Dosen pembimbing': 'I Made Sudarma', 'Mulai magang': '2026-08-01' }),
    inHouseRow('26FBS1003', { 'Status perkuliahan': 'Cuti', Alasan: 'Sakit', 'Tempat magang': 'Hotel Tidak Ada' }),
  ]
  for (const dry of [true, false]) {
    const res = await upload(app, `/api/students/import${dry ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file: await sheetFile([header, ...filled(rows)]) })
    expect(res.status).toBe(422)
    expect(await errorsOf(res)).toEqual([2, 3, 4].map((row) => ({ row, column: 'Status perkuliahan', message: s1 })))
  }
  expect(await db.select().from(studentProfiles)).toEqual([])
})

test('an In house row with Kembali dari tempat magang lands in Menunggu laporan', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const mulia = await makePartner('Hotel Mulia Bali')
  const res = await run([inHouseRow('26FBS1001', { 'Tempat magang': 'Hotel Mulia Bali', 'Dosen pembimbing': 'I Made Sudarma', 'Mulai magang': '2026-05-01', 'Kembali dari tempat magang': '2026-10-20' })])
  expect(await res.json()).toMatchObject({ imported: 1 })
  const cookie = await cookieFor(app)
  const list = await (await call(app, 'GET', '/api/students?magang=menunggu_laporan', { cookie })).json()
  expect(list.items).toHaveLength(1)
  expect(list.items[0]).toMatchObject({
    nim: '26FBS1001', status: 'in_house', statusSince: '2026-10-20', ojtPartner: { id: mulia.id }, supervisor: { id: made.id },
    magang: { state: 'menunggu_laporan', startedOn: '2026-05-01', endedOn: '2026-10-20', endedAs: 'kembali', laporan: null },
  })
  // Made by the import: Perbaiki corrects it, Urungkan never deletes it
  expect([...(await ownerDb.execute(sql`select from_import from magang`))]).toEqual([{ from_import: true }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('the import\'s Mitra error says to add it on the Mitra page', async () => {
  await makeDosen({ name: 'I Made Sudarma' })
  const res = await run([inHouseRow('26FBS1001', { 'Status perkuliahan': 'Training', 'Tempat magang': 'Hotel Baru', 'Dosen pembimbing': 'I Made Sudarma' })])
  expect(await errorsOf(res)).toEqual([{ row: 2, column: 'Tempat magang', message: 'Mitra Hotel Baru belum ada. Tambahkan di halaman Mitra dulu, tulis namanya sama persis.' }])
})

test('a kelas code must be a kelas of the row\'s Gelombang masuk', async () => {
  await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const nr = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A', intakeWave: 'non_reguler' })
  const row = (nim: string, wave: string, kelas: string): Row => { const r: Row = [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', kelas]; r[at('Gelombang masuk')] = wave; return r }
  expect((await errorsOf(await run([row('26FBS1001', 'Malam', 'FBS1-26NA')])))[0]).toMatchObject({ row: 2, column: 'Gelombang masuk' })
  expect((await errorsOf(await run([row('26FBS1001', 'Non-reguler', 'FBS1-26A')])))[0]).toMatchObject({ row: 2, column: 'Kelas' })
  expect(await (await run([row('26FBS1001', 'Non-reguler', 'FBS1-26NA'), row('26FBS1002', '', 'FBS1-26A')])).json()).toMatchObject({ imported: 2 })
  const items = (await (await call(app, 'GET', '/api/students?sort=nim', { cookie: await cookieFor(app) })).json()).items
  expect(items.map((s: { intakeWave: string; cohort: { name: string } }) => [s.intakeWave, s.cohort.name])).toEqual([['non_reguler', 'FBS1-26NA'], ['reguler', 'FBS1-26A']])
  expect(nr.id).toBeTruthy()
})

// Final review I1: files made from the template before Gelombang masuk existed (the usability kit's) still import
test('a file without the Gelombang masuk column imports as Reguler', async () => {
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  const old = header.filter((h) => h !== 'Gelombang masuk')
  const row = defined(filled([['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', 'FBS1-26A']])[0])
  const res = await upload(app, '/api/students/import', { cookie: await cookieFor(app), file: await sheetFile([old, row]) })
  expect(await res.json()).toMatchObject({ imported: 1 })
  expect((await (await call(app, 'GET', '/api/students', { cookie: await cookieFor(app) })).json()).items[0]).toMatchObject({ intakeWave: 'reguler', cohort: { id: kelas.id } })
})

// Final review I2: the kelas is read before the transaction (kasir is asked in between); a gelombang change meanwhile
// must not let a Reguler student into what is now NR-A
test('a kelas switched to Non-reguler during the import is checked again', async () => {
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' })
  fakeKasir.configured = true
  fakeKasir.accounts = [account('99XX0001', 1000, 1000)]
  const all = fakeKasirClient.all
  fakeKasirClient.all = async () => {
    await db.update(cohorts).set({ intakeWave: 'non_reguler' }).where(eq(cohorts.id, kelas.id))
    return all.call(fakeKasirClient)
  }
  try {
    const res = await run([['26FBS1001', 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', 0, 0, '', '', 'A']])
    expect(res.status).not.toBe(200)
  } finally {
    fakeKasirClient.all = all
  }
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken')).toEqual([])
})

test('the import cleans emails and phones: a repeat in other casing is caught, and a phone missing its 0 gets it back while 62 becomes +62', async () => {
  const row = (nim: string, email: string, phone: string | number) => [nim, 'Ayu', 'P', 2026, '', 'D1', 'FBS', 'In house', '', '', email, phone]
  const repeat = await run([row('26FBS1001', 'Ayu@Mail.test', '081234567890'), row('26FBS1002', ' ayu@mail.TEST ', '081234567891')])
  expect(await errorsOf(repeat)).toEqual([{ row: 3, column: 'Email', message: 'Email ayu@mail.test muncul lebih dari sekali' }])
  // Two students may share a phone (a parent's), so a phone is never a repeat
  expect(await (await run([row('26FBS1001', 'A@mail.test', 81234567890), row('26FBS1002', '', '6281234567890')])).json()).toMatchObject({ imported: 2 })
  const stored = await db.select({ email: users.email, phone: users.phone }).from(users).innerJoin(students, eq(students.userId, users.id)).orderBy(asc(students.nim))
  expect(stored).toEqual([{ email: 'a@mail.test', phone: '081234567890' }, { email: null, phone: '+6281234567890' }])
})
