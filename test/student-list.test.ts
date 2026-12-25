import { beforeEach, expect, onTestFinished, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import { examGrades, magang } from '../src/modules/magang/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { FACET_CONNECTIONS, facetSlots } from '../src/modules/students/list.ts'
import { studentProfiles, students } from '../src/modules/students/schema.ts'
import { users } from '../src/modules/auth/schema.ts'
import { UNUSABLE_PASSWORD_HASH } from '../src/lib/passwords.ts'
import { call, cookieFor, lanjutBody, makeDosen, makePartner, makeStudent, readXlsx, studentView } from './helpers.ts'
import { gradeAll, makeCandidate, makeRound } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
// The profiles of the students holding these NIMs
const byNim = (...nims: string[]) => inArray(studentProfiles.studentId, db.select({ id: students.id }).from(students).where(inArray(students.nim, nims)))
const M = 4_500_000
let cookie: string

// 6 students. D1: Ayu, Budi, Dani, Eka. Balance > 0: Ayu, Ayu Dewi, Dani (13.5M in all).
beforeEach(async () => {
  cookie = await cookieFor(app)
  const s = (o: Parameters<typeof makeStudent>[0]) => makeStudent(o)
  await s({ nim: '26FBS1001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1', gender: 'p', intakeYear: 2026, status: 'in_house', outstandingBalance: M })
  await s({ nim: '26FBS1002', name: 'Budi Santoso', jurusan: 'FBS', level: 'd1', gender: 'l', intakeYear: 2026, status: 'training' })
  await s({ nim: '25FBS2001', name: 'Ayu Dewi', jurusan: 'FBS', level: 'd2', gender: 'p', intakeYear: 2025, status: 'keluar', outstandingBalance: M })
  await s({ nim: '25HK2001', name: 'Citra Wulan', jurusan: 'HK', level: 'd2', gender: 'p', intakeYear: 2025, status: 'in_house' })
  await s({ nim: '26HK1001', name: 'Dani Putra', jurusan: 'HK', level: 'd1', gender: 'l', intakeYear: 2026, status: 'in_house', outstandingBalance: M })
  await s({ nim: '26HK1002', name: 'Eka Sari', jurusan: 'HK', level: 'd1', gender: 'p', intakeYear: 2026, status: 'in_house' })
})

const list = (qs = '') => studentView(app, qs, cookie)
const counts = (facet: { value: string; count: number }[]) => Object.fromEntries(facet.map((f) => [f.value, f.count]))
const idOf = async (nim: string) => defined((await db.select({ id: studentProfiles.id }).from(studentProfiles).where(byNim(nim)))[0]).id
// Mulai magang for the In house students holding these NIMs
const mulai = async (supervisorId: string, ojtPartnerId: string, ...nims: string[]) => {
  const ids = await Promise.all(nims.map(idOf))
  const res = await call(app, 'POST', '/api/magang/start', { cookie, json: { target: { ids }, ojtPartnerId, supervisorId } })
  expect(await res.json()).toEqual({ changed: nims.length, changedIds: [...ids].sort(), skipped: [] })
}

test('counts for one filter follow every other filter and the search', async () => {
  const d1 = await list('?level=d1')
  expect(d1.total).toBe(4)
  expect(counts(d1.facets.jurusan)).toMatchObject({ FBS: 2, HK: 2 })
  expect(counts(d1.facets.level)).toEqual({ d1: 4, d2: 2, d3: 0 })

  expect((await list('?level=d1&level=d2')).total).toBe(6)

  const ayu = await list('?search=ayu')
  expect(ayu.total).toBe(2)
  expect(counts(ayu.facets.level)).toEqual({ d1: 1, d2: 1, d3: 0 })
  expect(counts(ayu.facets.jurusan)).toMatchObject({ FBS: 2, HK: 0 })
  expect(counts(ayu.facets.gender)).toEqual({ l: 0, p: 2 })
  expect(counts(ayu.facets.payment)).toEqual({ lunas: 0, belum: 2, belum_diisi: 0 })
  expect(counts(ayu.facets.intakeYear)).toEqual({ '2026': 1, '2025': 1 })
})

test('zero options still appear and tahun masuk is newest first', async () => {
  const r = await list()
  expect(r.facets.status).toEqual([
    { value: 'in_house', count: 4 }, { value: 'training', count: 1 }, { value: 'cuti', count: 0 }, { value: 'keluar', count: 1 }, { value: 'lulus', count: 0 }, { value: 'naik_program', count: 0 },
  ])
  expect(r.facets.intakeYear.map((f: { value: string }) => f.value)).toEqual(['2026', '2025'])
  expect(r.facets.payment).toEqual([{ value: 'lunas', count: 3 }, { value: 'belum', count: 3 }, { value: 'belum_diisi', count: 0 }])
  // a tahun masuk with no match under the other filters stays listed with zero
  expect(counts((await list('?status=training')).facets.intakeYear)).toEqual({ '2026': 1, '2025': 0 })
})

test('totals cover the whole filter, not just the page', async () => {
  const r = await list('?pageSize=1')
  expect(r.items).toHaveLength(1)
  expect(r).toMatchObject({ page: 1, pageSize: 1, total: 6, totals: { lunas: 3, belumLunas: 3, outstanding: 3 * M } })
  expect((await list('?jurusan=HK')).totals).toEqual({ lunas: 2, belumLunas: 1, belumDiisi: 0, outstanding: M })
  expect((await list()).pageSize).toBe(50)
})

test('totals ignore the payment filter, like its facet, so the payment tiles keep their numbers', async () => {
  const all = { lunas: 3, belumLunas: 3, outstanding: 3 * M }
  expect(await list('?payment=lunas')).toMatchObject({ total: 3, totals: all })
  expect(await list('?payment=belum')).toMatchObject({ total: 3, totals: all })
  expect(await list('?payment=lunas&payment=belum')).toMatchObject({ total: 6, totals: all })
  expect(await list('?payment=lunas&jurusan=HK')).toMatchObject({ total: 2, totals: { lunas: 2, belumLunas: 1, outstanding: M } })
})

test('an empty Total bayar is its own payment group', async () => {
  await makeStudent({ nim: '26FBS1009', name: 'Nanda', jurusan: 'FBS', level: 'd1', totalFee: null })
  const r = await list()
  expect(counts(r.facets.payment)).toEqual({ lunas: 3, belum: 3, belum_diisi: 1 })
  expect(r).toMatchObject({ total: 7, totals: { lunas: 3, belumLunas: 3, belumDiisi: 1, outstanding: 3 * M } })
  const empty = await list('?payment=belum_diisi')
  expect(empty.items.map((s: { nim: string }) => s.nim)).toEqual(['26FBS1009'])
  expect(empty.items[0]).toMatchObject({ totalFee: null, paidAmount: null, outstandingBalance: null })
  expect((await list('?payment=lunas')).items.map((s: { nim: string }) => s.nim)).not.toContain('26FBS1009')
})

test('sorting by balance date puts students without a date last when descending', async () => {
  const stamp = (nim: string, at: string) => db.update(students).set({ balanceUpdatedAt: new Date(at) }).where(eq(students.nim, nim))
  await stamp('26FBS1001', '2026-10-01T00:00:00Z')
  await stamp('25FBS2001', '2026-11-01T00:00:00Z')
  const nims = async (qs: string) => (await list(qs)).items.map((i: { nim: string }) => i.nim)
  expect(await nims('?sort=balanceUpdatedAt&dir=desc')).toEqual(['25FBS2001', '26FBS1001', '25HK2001', '26FBS1002', '26HK1001', '26HK1002'])
  expect(await nims('?sort=balanceUpdatedAt')).toEqual(['25HK2001', '26FBS1002', '26HK1001', '26HK1002', '26FBS1001', '25FBS2001'])
})

test('payment and gender filters', async () => {
  const belum = await list('?payment=belum')
  expect(belum.items.map((i: { nim: string }) => i.nim)).toEqual(['25FBS2001', '26FBS1001', '26HK1001'])
  const lunasP = await list('?payment=lunas&gender=p')
  expect(lunasP.items.map((i: { nim: string }) => i.nim)).toEqual(['25HK2001', '26HK1002'])
  expect((await list('?intakeYear=2025&status=keluar&status=training')).items.map((i: { nim: string }) => i.nim)).toEqual(['25FBS2001'])
  expect((await call(app, 'GET', '/api/students?intakeYear=2025-ganjil', { cookie })).status).toBe(422)
})

// Seven list reads, each with facets: can pass the 5 s default under full-suite load
test('sorting by a column, ties broken by NIM', async () => {
  const nims = async (qs: string) => (await list(qs)).items.map((i: { nim: string }) => i.nim)
  expect(await nims('?sort=balance&dir=desc')).toEqual(['25FBS2001', '26FBS1001', '26HK1001', '25HK2001', '26FBS1002', '26HK1002'])
  expect(await nims('?sort=balance')).toEqual(['25HK2001', '26FBS1002', '26HK1002', '25FBS2001', '26FBS1001', '26HK1001'])
  expect(await nims('?sort=status')).toEqual(['25HK2001', '26FBS1001', '26HK1001', '26HK1002', '26FBS1002', '25FBS2001'])
  expect(await nims('?sort=intakeYear&dir=desc')).toEqual(['26FBS1001', '26FBS1002', '26HK1001', '26HK1002', '25FBS2001', '25HK2001'])
  // Angkatan defaults to the tahun masuk's last two digits here
  await db.update(studentProfiles).set({ angkatan: 25 }).where(byNim('26HK1002'))
  await db.update(studentProfiles).set({ angkatan: 24 }).where(byNim('25HK2001'))
  expect(await nims('?sort=angkatan')).toEqual(['25HK2001', '25FBS2001', '26HK1002', '26FBS1001', '26FBS1002', '26HK1001'])
  expect(await nims('?sort=angkatan&dir=desc')).toEqual(['26FBS1001', '26FBS1002', '26HK1001', '25FBS2001', '26HK1002', '25HK2001'])
  expect(await nims('?sort=name')).toEqual(['25FBS2001', '26FBS1001', '26FBS1002', '25HK2001', '26HK1001', '26HK1002'])
}, 20_000)

test('the download holds every matching row with labels', async () => {
  await db.update(students).set({ birthPlace: 'Gianyar', birthDate: '2004-01-02' }).where(eq(students.nim, '26HK1002'))
  const res = await call(app, 'GET', '/api/students/export?jurusan=HK', { cookie })
  expect(res.status).toBe(200)
  expect(res.headers.get('content-disposition')).toContain('database-mahasiswa.xlsx')
  const rows = await readXlsx(res)
  expect(rows[0]).toEqual(['NIM', 'NIK', 'Nama', 'Gender', 'Tempat lahir', 'Tanggal lahir', 'Tahun masuk', 'Gelombang masuk', 'Angkatan', 'Program', 'Asal', 'Jurusan', 'Status perkuliahan', 'Sejak', 'Status wisuda', 'Gelombang', 'Status alumni', 'Tempat kerja', 'Alumni sejak', 'Total bayar', 'Sudah dibayar', 'Sisa bayar', 'Diperbarui', 'Email', 'No HP', 'Akun login', 'Alamat', 'Kontak darurat', 'Hubungan kontak darurat', 'No HP kontak darurat', 'Kelas', 'Tempat magang', 'Dosen pembimbing', 'Mulai magang', 'Kembali dari tempat magang', 'Laporan diterima', 'Nilai ujian laporan magang'])
  expect(rows.slice(1).map((r) => [...r.slice(0, 13), ...r.slice(19, 23)])).toEqual([
    ['25HK2001', '', 'Citra Wulan', 'Perempuan', 'Denpasar', '2005-07-16', '2025', 'Reguler', '25', 'D2', 'Baru', 'HK', 'In house', '0', '0', '0', ''],
    ['26HK1001', '', 'Dani Putra', 'Laki-laki', 'Denpasar', '2005-07-16', '2026', 'Reguler', '26', 'D1', 'Baru', 'HK', 'In house', '4500000', '0', '4500000', ''],
    ['26HK1002', '', 'Eka Sari', 'Perempuan', 'Gianyar', '2004-01-02', '2026', 'Reguler', '26', 'D1', 'Baru', 'HK', 'In house', '0', '0', '0', ''],
  ])
})

test('Admin Sistem cannot list or download', async () => {
  const c = await cookieFor(app, 'admin_sistem')
  expect((await call(app, 'GET', '/api/students', { cookie: c })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/export', { cookie: c })).status).toBe(403)
})

// Pimpinan reads the list (owner, 2026-11-30) but the Excel with every student's data stays with Staf Akademik
test('Pimpinan lists but does not download', async () => {
  const c = await cookieFor(app, 'pimpinan')
  expect((await call(app, 'GET', '/api/students', { cookie: c })).status).toBe(200)
  expect((await call(app, 'GET', '/api/students/export', { cookie: c })).status).toBe(403)
})

// The staff Beranda reads only how many students match. The list would also work out every filter's counts, about 20
// queries for one number, and five at once kept the other requests waiting for a database connection.
test('Jumlah mahasiswa gives the total of the list for the same search and filters, and nothing else', async () => {
  const count = async (qs: string, c = cookie) => {
    const res = await call(app, 'GET', `/api/students/count${qs}`, { cookie: c })
    expect(res.status).toBe(200)
    return res.json()
  }
  for (const qs of ['', '?level=d1', '?search=ayu', '?jurusan=HK&status=in_house', '?payment=belum', '?wisuda=tidak_ikut', '?kelas=none']) {
    expect(await count(qs)).toEqual({ total: (await list(qs)).total })
  }
  expect(await count('?level=d1', await cookieFor(app, 'pimpinan'))).toEqual({ total: 4 })
  expect((await call(app, 'GET', '/api/students/count')).status).toBe(401)
  for (const role of ['admin_sistem', 'dosen', 'mahasiswa'] as const) expect((await call(app, 'GET', '/api/students/count', { cookie: await cookieFor(app, role) })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/count?level=d9', { cookie })).status).toBe(422)
})

// The 18 filter counts of one list ran at once, so two or three lists took every database connection and the login
// check of any other request waited about 2 s for one (Sentry, 2026-12-12). They now share a few connections, and come
// from their own request, so a page turn or a sort reads only the rows and the total.
test('the list answers while every filter-count slot is taken; the filter counts wait for a free one', async () => {
  const release: (() => void)[] = []
  const held = Array.from({ length: FACET_CONNECTIONS }, () => facetSlots(() => new Promise<void>((r) => release.push(r))))
  // The slots are shared by every test of this file: a failure or a timeout here must not leave them taken
  onTestFinished(() => release.forEach((r) => r()))
  let done = false
  const counting = call(app, 'GET', '/api/students/facets?level=d1', { cookie }).then((res) => ((done = true), res))
  const page = await call(app, 'GET', '/api/students?level=d1&sort=name&page=1', { cookie })
  expect(page.status).toBe(200)
  expect(Object.keys(await page.json()).sort()).toEqual(['items', 'page', 'pageSize', 'total'])
  expect((await call(app, 'GET', '/api/students/count', { cookie })).status).toBe(200)
  await new Promise((r) => setTimeout(r, 500))
  expect(done).toBe(false)
  for (const r of release) r()
  await Promise.all(held)
  const res = await counting
  expect(res.status).toBe(200)
  expect(Object.keys(await res.json()).sort()).toEqual(['facets', 'totals'])
})

test('Staf Akademik and Pimpinan read the filter counts', async () => {
  expect((await call(app, 'GET', '/api/students/facets?level=d1', { cookie: await cookieFor(app, 'pimpinan') })).status).toBe(200)
  expect((await call(app, 'GET', '/api/students/facets')).status).toBe(401)
  for (const role of ['admin_sistem', 'dosen', 'mahasiswa'] as const) expect((await call(app, 'GET', '/api/students/facets', { cookie: await cookieFor(app, role) })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/facets?level=d9', { cookie })).status).toBe(422)
})

test('Staf Akademik and Pimpinan read one student', async () => {
  const id = defined((await db.select().from(studentProfiles).where(byNim('26FBS1001')))[0]).id
  expect((await call(app, 'GET', `/api/students/${id}`)).status).toBe(401)
  expect((await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app, 'pimpinan') })).status).toBe(200)
  for (const role of ['admin_sistem', 'dosen', 'mahasiswa'] as const) expect((await call(app, 'GET', `/api/students/${id}`, { cookie: await cookieFor(app, role) })).status).toBe(403)
  const missing = await call(app, 'GET', `/api/students/${crypto.randomUUID()}`, { cookie })
  expect([missing.status, (await missing.json()).error.code]).toEqual([404, 'STUDENT_NOT_FOUND'])
})

test('the Dosen pembimbing filter shows who each dosen supervises', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const ketut = await makeDosen({ name: 'Ketut Ardana' })
  const hotel = await makePartner()
  await mulai(made.id, hotel.id, '26FBS1001', '26HK1001')
  await mulai(ketut.id, hotel.id, '25HK2001')
  expect((await list()).facets.supervisor).toEqual([
    { value: 'none', label: 'Tidak sedang magang', count: 3 },
    { value: made.id, label: 'I Made Sudarma', count: 2 },
    { value: ketut.id, label: 'Ketut Ardana', count: 1 },
  ])
  const r = await list(`?supervisor=${made.id}`)
  expect(r.items.map((s: { nim: string }) => s.nim)).toEqual(['26FBS1001', '26HK1001'])
  expect(r.items[0].supervisor).toEqual({ id: made.id, name: 'I Made Sudarma' })
  expect(counts((await list(`?supervisor=${made.id}&jurusan=HK`)).facets.supervisor)).toEqual({ none: 1, [made.id]: 1, [ketut.id]: 1 })
  const rows = await readXlsx(await call(app, 'GET', `/api/students/export?supervisor=${made.id}`, { cookie }))
  expect(rows.slice(1).map((row) => row.at(-5))).toEqual(['I Made Sudarma', 'I Made Sudarma'])
})

test('sorting by Tempat magang or Dosen pembimbing keeps students without one last, either way', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const ketut = await makeDosen({ name: 'Ketut Ardana' })
  const ubud = await makePartner('Ubud Garden Resort')
  const kuta = await makePartner('Kuta Harbour Hotel')
  // Budi is Training already: his magang, written as an import would
  await insertMagang(db, { profileId: await idOf('26FBS1002'), supervisorId: ketut.id, partnerId: ubud.id, startedOn: null, fromImport: true })
  await mulai(made.id, kuta.id, '26HK1002')
  const firstThree = async (qs: string) => (await list(qs)).items.slice(0, 3).map((s: { nim: string }) => s.nim)
  expect(await firstThree('?sort=supervisor')).toEqual(['26HK1002', '26FBS1002', '25FBS2001'])
  expect(await firstThree('?sort=supervisor&dir=desc')).toEqual(['26FBS1002', '26HK1002', '25FBS2001'])
  expect(await firstThree('?sort=ojtPartner')).toEqual(['26HK1002', '26FBS1002', '25FBS2001'])
  expect(await firstThree('?sort=ojtPartner&dir=desc')).toEqual(['26FBS1002', '26HK1002', '25FBS2001'])
  // The list and the download name the partner
  expect((await list('?sort=ojtPartner')).items[0].ojtPartner).toEqual({ id: kuta.id, name: 'Kuta Harbour Hotel' })
  const sheet = await readXlsx(await call(app, 'GET', '/api/students/export?sort=ojtPartner', { cookie }))
  const at = defined(sheet[0]).indexOf('Tempat magang')
  expect(defined(sheet[1]).slice(at, at + 2)).toEqual(['Kuta Harbour Hotel', 'I Made Sudarma'])
})

test('the Wisuda and Alumni filters combine, each with its counts', async () => {
  const round = await makeRound({ registrationClosesOn: '2099-03-31' })
  const mk = async (nim: string, c: Omit<Parameters<typeof makeCandidate>[0], 'profileId'>, alumni?: 'alumni' | 'on_board') => {
    const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'lulus', ...(alumni ? { alumniStatus: alumni, ...(alumni === 'on_board' ? { workplace: 'Kapal Ocean Pearl' } : {}) } : {}) })
    await makeCandidate({ profileId: s.profileId, ...c })
  }
  await mk('24FBS1001', { roundId: round.id })                                         // Belum bayar
  await mk('24FBS1002', {})                                                            // Menunggu
  await mk('24FBS1003', { roundId: round.id, tidakIkut: 'Sakit' }, 'on_board')
  await mk('24FBS1004', { batal: 'Tidak akan ikut' }, 'alumni')
  const all = await list()
  expect(all.facets.wisuda).toEqual([
    { value: 'belum_bayar', count: 1 }, { value: 'belum_lunas', count: 0 }, { value: 'terdaftar', count: 0 }, { value: 'tidak_ikut', count: 1 },
    { value: 'menunggu', count: 1 }, { value: 'sudah_diwisuda', count: 0 }, { value: 'batal', count: 1 },
  ])
  expect(all.facets.alumni).toEqual([{ value: 'alumni', count: 1 }, { value: 'landbase', count: 0 }, { value: 'on_board', count: 1 }])
  expect(counts(all.facets.status)).toEqual({ in_house: 4, training: 1, cuti: 0, keluar: 1, lulus: 4, naik_program: 0 }) // the six from beforeEach
  const picked = await list('?status=lulus&wisuda=tidak_ikut&alumni=on_board')
  expect(picked.items.map((s: { nim: string }) => s.nim)).toEqual(['24FBS1003'])
  expect(picked.items[0].graduation).toEqual({ recordId: expect.any(String), word: 'tidak_ikut', roundName: round.name, lastRoundName: null, reason: expect.any(String), batalReason: null, waitingBecause: null, feePaid: false, lulusVia: 'luluskan' })
  expect(counts(picked.facets.alumni)).toEqual({ alumni: 0, landbase: 0, on_board: 1 }) // a facet's counts follow the other filters
  expect(picked.total).toBe(1)
  // a student with no wisuda record never matches a Wisuda filter
  expect((await list(`?${['belum_bayar', 'belum_lunas', 'terdaftar', 'tidak_ikut', 'menunggu', 'sudah_diwisuda', 'batal'].map((w) => `wisuda=${w}`).join('&')}`)).total).toBe(4)
})

test('the download has the three statuses, the workplace and the dates', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2026-10-14', alumniStatus: 'landbase', alumniSince: '2027-01-05', workplace: 'The Mulia Resort' })
  await makeCandidate({ profileId: s.profileId, roundId: (await makeRound({ name: 'Gelombang 2', closed: true })).id, outcome: 'hadir' })
  const sheet = await readXlsx(await call(app, 'GET', '/api/students/export?search=24FBS1001', { cookie }))
  const head = defined(sheet[0], 'the header row')
  const row = defined(sheet[1], 'the student\'s row')
  const cell = (h: string) => row[head.indexOf(h)]
  expect([cell('Status perkuliahan'), cell('Sejak'), cell('Status wisuda'), cell('Gelombang'), cell('Status alumni'), cell('Tempat kerja'), cell('Alumni sejak')])
    .toEqual(['Lulus', '2026-10-14', 'Sudah diwisuda', 'Gelombang 2', 'Landbase', 'The Mulia Resort', '2027-01-05'])
})

test('two programs of one person share a NIM and still each land on one page', async () => {
  const d1 = await makeStudent({ nim: '20FBS0001', name: 'Zul', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  const d2 = await makeStudent({ nim: '20FBS0001', name: 'Zul', jurusan: 'FBS', level: 'd2', userId: d1.userId })
  for (const sort of ['nim', 'name', 'status']) {
    const page = async (n: number) => (await (await call(app, 'GET', `/api/students?search=20FBS0001&pageSize=1&page=${n}&sort=${sort}`, { cookie })).json()).items[0].id as string
    expect([await page(1), await page(2)].sort()).toEqual([d1.profileId, d2.profileId].sort())
  }
})

test('downloading the student list leaves an audit row with who, how many and which filter', async () => {
  const res = await call(app, 'GET', '/api/students/export?level=d1&search=Ayu', { cookie })
  expect(res.status).toBe(200)
  const rows = (await readXlsx(res)).length - 1
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.exported')))
  expect(log).toMatchObject({ entityType: 'student', after: { count: rows, filter: { level: ['d1'], search: 'Ayu' } } })
  expect(log.actorId).toBeTruthy()
})

// D1 -> D2 through the API; returns the D2 profile id
const continueToD2 = async (profileId: string, intakeYear = 2027) => {
  const res = await call(app, 'POST', `/api/students/${profileId}/continue`, { cookie, json: await lanjutBody({ level: 'd2', intakeYear }) })
  expect(res.status).toBe(201)
  return (await res.json()).id as string
}

test('Naik program rows are hidden unless asked for', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2024 })
  await continueToD2(s.profileId, 2024)
  const r = await list('?intakeYear=2024')
  expect(r.items.map((i: { level: string }) => i.level)).toEqual(['d2'])
  const only = await list('?intakeYear=2024&status=naik_program')
  expect(only.items.map((i: { level: string }) => i.level)).toEqual(['d1'])
  expect(counts(r.facets.status).naik_program).toBe(1)
})

test('origin facet and summary', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2024 })
  const d2 = await continueToD2(s.profileId, 2024)
  const r = await list('?intakeYear=2024&status=naik_program&status=in_house')
  const by = (level: string) => r.items.find((i: { level: string }) => i.level === level)
  expect(by('d2').origin).toEqual({ kind: 'lanjut', fromLevel: 'd1', fromStatus: 'naik_program', fromProfileId: s.profileId })
  expect(by('d1')).toMatchObject({ hasLaterProgram: true, origin: { kind: 'baru' } })
  expect(by('d2').hasLaterProgram).toBe(false)
  const fresh = await list('?search=26FBS1001')
  expect(fresh.items[0].origin).toEqual({ kind: 'baru', fromLevel: null, fromStatus: null, fromProfileId: null })
  const lanjut = await list('?origin=lanjut&status=naik_program&status=in_house')
  expect(lanjut.items.map((i: { id: string }) => i.id)).toEqual([d2])
  expect(counts(r.facets.origin)).toEqual({ baru: 1, lanjut: 1 })
  // the fresh student is outside intakeYear 2024; the facet follows the other filters
  expect(counts((await list('?status=naik_program&status=in_house&status=lulus')).facets.origin)).toEqual({ baru: 5, lanjut: 1 })
})

test('totals count a student with two programs once', async () => {
  const a = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2024, status: 'lulus', totalFee: 3000, outstandingBalance: 2400 })
  await continueToD2(a.profileId, 2024)
  await makeStudent({ nim: '24FBS1002', jurusan: 'FBS', level: 'd1', intakeYear: 2024, totalFee: 1000, outstandingBalance: 0 })
  const r = await list('?intakeYear=2024')
  expect(r.totals).toMatchObject({ lunas: 1, belumLunas: 1, outstanding: 2400 })
  expect(counts(r.facets.status).lulus).toBe(1)
  expect(r.total).toBe(3)
})

test('totals count a continued student once even when only their D1 row shows', async () => {
  const a = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2024, status: 'lulus', totalFee: 3000, outstandingBalance: 2400 })
  await continueToD2(a.profileId, 2024)
  const r = await list('?intakeYear=2024&level=d1')
  expect(r.items).toHaveLength(1)
  expect(r.totals).toMatchObject({ lunas: 0, belumLunas: 1, outstanding: 2400 })
})

test('export has Akun login next to the contact columns', async () => {
  const s = await makeStudent({ nim: '31FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2031 })
  await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, s.userId))
  const sheet = await readXlsx(await call(app, 'GET', '/api/students/export?search=31FBS1001', { cookie }))
  const head = defined(sheet[0], 'the header row')
  const row = defined(sheet[1], 'the student\'s row')
  expect(head.slice(head.indexOf('No HP'), head.indexOf('No HP') + 2)).toEqual(['No HP', 'Akun login'])
  expect(row[head.indexOf('Akun login')]).toBe('Aktif')
})

test('export has Asal', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', intakeYear: 2024, status: 'lulus' })
  await continueToD2(s.profileId, 2024)
  const sheet = await readXlsx(await call(app, 'GET', '/api/students/export?search=24FBS1001', { cookie }))
  const head = defined(sheet[0], 'the header row')
  const rows = sheet.slice(1)
  expect(head).toContain('Asal')
  expect(rows.map((r) => r[head.indexOf('Asal')]).sort()).toEqual(['Baru', 'Lanjut dari D1 (Lulus)'])
})

test('overpaid counts as lunas, paid without a total as belum diisi, and only what is owed adds up', async () => {
  const pay = (nim: string, totalFee: number | null, paidAmount: number) => db.update(students).set({ totalFee, paidAmount }).where(eq(students.nim, nim))
  await makeStudent({ nim: '26FBS1003', name: 'Fani', jurusan: 'FBS', level: 'd1', gender: 'p', intakeYear: 2026, status: 'in_house' })
  await pay('26FBS1001', 1000, 700) // owes 300
  await pay('26FBS1002', 1000, 1000) // lunas
  await pay('25FBS2001', 1000, 1500) // overpaid by 500
  await pay('26FBS1003', null, 500) // a paid amount but no total yet
  const r = await list('?jurusan=FBS')
  expect(r.totals).toEqual({ lunas: 2, belumLunas: 1, belumDiisi: 1, outstanding: 300 })
  expect((await list('?jurusan=FBS&payment=lunas')).total).toBe(2)
})

test('export has the six magang and wisuda columns', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const ubud = await makePartner('Ubud Garden Resort')
  await insertMagang(db, { profileId: await idOf('26FBS1002'), supervisorId: made.id, partnerId: ubud.id, startedOn: '2026-08-01' })
  await insertMagang(db, { profileId: await idOf('26FBS1001'), supervisorId: made.id, partnerId: ubud.id, startedOn: '2026-05-01', endedOn: '2026-09-01', endedAs: 'kembali' })
  await db.update(magang).set({ laporanDriveId: 'drive-1', laporanName: 'x.pdf', laporanReceivedOn: '2026-09-10', laporanReceivedAt: new Date('2026-09-10T02:00:00Z') }).where(eq(magang.studentProfileId, await idOf('26FBS1001')))
  // Stopped by a Cuti: its stop day is no Kembali
  await insertMagang(db, { profileId: await idOf('26HK1001'), supervisorId: made.id, partnerId: ubud.id, startedOn: '2026-05-01', endedOn: '2026-07-01', endedAs: 'berhenti' })
  const sheet = await readXlsx(await call(app, 'GET', '/api/students/export?search=26', { cookie }))
  const head = defined(sheet[0], 'the header row')
  const rows = sheet.slice(1)
  const six = ['Tempat magang', 'Dosen pembimbing', 'Mulai magang', 'Kembali dari tempat magang', 'Laporan diterima', 'Status wisuda']
  for (const h of six) expect(head).toContain(h)
  expect(head).not.toContain('Tempat OJT')
  expect(head).not.toContain('Selesai magang')
  expect(rows.map((r) => [r[0], ...six.map((h) => r[head.indexOf(h)])])).toEqual([
    ['26FBS1001', 'Ubud Garden Resort', 'I Made Sudarma', '2026-05-01', '2026-09-01', '2026-09-10', ''],
    ['26FBS1002', 'Ubud Garden Resort', 'I Made Sudarma', '2026-08-01', '', '', ''],
    ['26HK1001', 'Ubud Garden Resort', 'I Made Sudarma', '2026-05-01', '', '', ''],
    ['26HK1002', '', '', '', '', '', ''],
  ])
})

test('the Magang list export has that list\'s columns', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const ubud = await makePartner('Ubud Garden Resort')
  await mulai(made.id, ubud.id, '26HK1002', '26FBS1001')
  const today = witaDate(new Date())
  const sedang = await call(app, 'GET', '/api/students/export?magang=sedang', { cookie })
  expect(sedang.headers.get('content-disposition')).toContain('magang-sedang.xlsx')
  // Budi (26FBS1002) is Training with no magang recorded: he is in the list, with nothing to show for it
  expect(await readXlsx(sedang)).toEqual([
    ['NIM', 'Nama', 'Program', 'Jurusan', 'Kelas', 'Angkatan', 'Tempat magang', 'Dosen pembimbing', 'Mulai magang', 'Lama (bulan)'],
    ['26FBS1001', 'Ayu Lestari', 'D1', 'FBS', '', '26', 'Ubud Garden Resort', 'I Made Sudarma', today, '0'],
    ['26FBS1002', 'Budi Santoso', 'D1', 'FBS', '', '26', '', '', '', ''],
    ['26HK1002', 'Eka Sari', 'D1', 'HK', '', '26', 'Ubud Garden Resort', 'I Made Sudarma', today, '0'],
  ])
  expect((await call(app, 'POST', '/api/magang/return', { cookie, json: { target: { ids: [await idOf('26HK1002'), await idOf('26FBS1001')] } } })).status).toBe(200)
  const waiting = await call(app, 'GET', '/api/students/export?magang=menunggu_laporan&jurusan=FBS&jurusan=HK', { cookie })
  expect(waiting.headers.get('content-disposition')).toContain('magang-menunggu_laporan.xlsx')
  expect(await readXlsx(waiting)).toEqual([
    ['NIM', 'Nama', 'Program', 'Jurusan', 'Kelas', 'Angkatan', 'Tempat magang', 'Dosen pembimbing', 'Kembali dari tempat magang', 'Biaya kuliah'],
    ['26FBS1001', 'Ayu Lestari', 'D1', 'FBS', '', '26', 'Ubud Garden Resort', 'I Made Sudarma', today, 'sisa Rp 4.500.000'],
    ['26HK1002', 'Eka Sari', 'D1', 'HK', '', '26', 'Ubud Garden Resort', 'I Made Sudarma', today, 'Lunas'],
  ])
  // Two lists at once is no one list: the whole student file, as before
  expect((await call(app, 'GET', '/api/students/export?magang=sedang&magang=belum', { cookie })).headers.get('content-disposition')).toContain('database-mahasiswa.xlsx')
})

test('the Belum magang and Menunggu lunas exports have their own columns', async () => {
  const made = await makeDosen({ name: 'I Made Sudarma' })
  const ubud = await makePartner('Ubud Garden Resort')
  // Belum magang: In house, no magang or the latest one stopped (Berhenti), which names where
  await insertMagang(db, { profileId: await idOf('26HK1001'), supervisorId: made.id, partnerId: ubud.id, startedOn: '2026-05-01', endedOn: '2026-07-01', endedAs: 'berhenti' })
  const belum = await call(app, 'GET', '/api/students/export?magang=belum', { cookie })
  expect(belum.headers.get('content-disposition')).toContain('magang-belum.xlsx')
  expect(await readXlsx(belum)).toEqual([
    ['NIM', 'Nama', 'Program', 'Jurusan', 'Kelas', 'Angkatan', 'Pernah berhenti di'],
    ['25HK2001', 'Citra Wulan', 'D2', 'HK', '', '25', ''],
    ['26FBS1001', 'Ayu Lestari', 'D1', 'FBS', '', '26', ''],
    ['26HK1001', 'Dani Putra', 'D1', 'HK', '', '26', 'Ubud Garden Resort'],
    ['26HK1002', 'Eka Sari', 'D1', 'HK', '', '26', ''],
  ])
  // Menunggu lunas: back from the tempat magang with the laporan in; biaya kuliah owing, lunas, or with no Total bayar yet
  for (const nim of ['26FBS1001', '25HK2001', '26HK1002']) {
    const profileId = await idOf(nim)
    await insertMagang(db, { profileId, supervisorId: made.id, partnerId: ubud.id, startedOn: '2026-05-01', endedOn: '2026-09-01', endedAs: 'kembali' })
    await db.update(magang).set({ laporanDriveId: `drive-${nim}`, laporanName: 'x.pdf', laporanReceivedOn: '2026-09-10', laporanReceivedAt: new Date('2026-09-10T02:00:00Z') }).where(eq(magang.studentProfileId, profileId))
  }
  await db.update(students).set({ totalFee: null }).where(eq(students.nim, '26HK1002'))
  // Citra's three dosen are done (average 76.5); two of Ayu's three; none of Eka's
  await gradeAll(await idOf('25HK2001'), 'ujian_laporan', 76.5)
  await gradeAll(await idOf('26FBS1001'), 'ujian_laporan', 80)
  const ayu = firstRow(await db.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, await idOf('26FBS1001'))))
  await db.update(examGrades).set({ scoreMateri: null }).where(and(eq(examGrades.magangId, ayu.id), eq(examGrades.role, 'penguji_2')))
  const lunas = await call(app, 'GET', '/api/students/export?magang=menunggu_lunas', { cookie })
  expect(lunas.headers.get('content-disposition')).toContain('magang-menunggu_lunas.xlsx')
  expect(await readXlsx(lunas)).toEqual([
    ['NIM', 'Nama', 'Program', 'Jurusan', 'Kelas', 'Angkatan', 'Tempat magang', 'Dosen pembimbing', 'Laporan diterima', 'Nilai ujian laporan magang', 'Nilai tugas akhir', 'Biaya kuliah'],
    ['25HK2001', 'Citra Wulan', 'D2', 'HK', '', '25', 'Ubud Garden Resort', 'I Made Sudarma', '2026-09-10', '76.5', '', 'Lunas'],
    ['26FBS1001', 'Ayu Lestari', 'D1', 'FBS', '', '26', 'Ubud Garden Resort', 'I Made Sudarma', '2026-09-10', '2 dari 3 dosen', '', 'sisa Rp 4.500.000'],
    ['26HK1002', 'Eka Sari', 'D1', 'HK', '', '26', 'Ubud Garden Resort', 'I Made Sudarma', '2026-09-10', '0 dari 3 dosen', '', 'Total bayar belum diisi'],
  ])
})

test('filters, sorts and downloads by gelombang masuk', async () => {
  await db.update(studentProfiles).set({ intakeWave: 'non_reguler' }).where(byNim('26HK1002'))
  const nr = await list('?intakeWave=non_reguler')
  expect(nr.items.map((i: { nim: string }) => i.nim)).toEqual(['26HK1002'])
  expect(counts((await list()).facets.intakeWave)).toEqual({ reguler: 5, non_reguler: 1 })
  expect((await list('?sort=intakeWave&dir=desc')).items[0].nim).toBe('26HK1002')
  const sheet = await readXlsx(await call(app, 'GET', '/api/students/export?search=26HK1002', { cookie }))
  const head = defined(sheet[0], 'the header row')
  const rows = sheet.slice(1)
  expect(head.indexOf('Gelombang masuk')).toBe(head.indexOf('Tahun masuk') + 1)
  expect(defined(rows[0])[head.indexOf('Gelombang masuk')]).toBe('Non-reguler')
})

test('a page past the end is empty with the true total, and % and _ in the search are plain characters', async () => {
  const all = (await list()).total
  expect(await list('?page=99&pageSize=20')).toMatchObject({ items: [], page: 99, total: all })
  // Unescaped, _ would match any one character and % anything, so every student would come back
  expect((await list('?search=_')).total).toBe(0)
  expect((await list('?search=%25')).total).toBe(0)
  expect((await list('?search=a_')).total).toBe(0)
})

test('the Akun login column and facet read the account\'s password state', async () => {
  const set = async (nim: string, v: Partial<typeof users.$inferInsert>) =>
    db.update(users).set(v).where(eq(users.id, (await makeStudent({ nim, jurusan: 'FBS', level: 'd1', intakeYear: 2031 })).userId))
  await set('31FBS1001', { passwordHash: UNUSABLE_PASSWORD_HASH })
  await set('31FBS1002', { mustChangePassword: true, passwordSetAt: new Date() })
  await set('31FBS1003', { mustChangePassword: true, passwordSetAt: new Date(Date.now() - 8 * 24 * 3600_000) })
  await set('31FBS1004', { mustChangePassword: false })
  const r = await list('?intakeYear=2031')
  expect(Object.fromEntries(r.items.map((i: { nim: string; loginState: string }) => [i.nim, i.loginState])))
    .toEqual({ '31FBS1001': 'belum_aktif', '31FBS1002': 'menunggu', '31FBS1003': 'kedaluwarsa', '31FBS1004': 'aktif' })
  expect(counts(r.facets.login)).toEqual({ belum_aktif: 1, menunggu: 1, kedaluwarsa: 1, aktif: 1 })
  expect((await list('?intakeYear=2031&login=menunggu&login=kedaluwarsa')).items.map((i: { nim: string }) => i.nim).sort()).toEqual(['31FBS1002', '31FBS1003'])
})

// Payment is counted once per student, but the Lunas tick is an entry's own: the newest program's decides, not whichever row
// Postgres reads first
test('the payment tiles count a student with two programs by the newest one\'s Lunas tick', async () => {
  const ticked = { lunasConfirmedAt: new Date(), lunasConfirmedBy: (await makeDosen()).id }
  const both = async (nim: string, which: 'd1' | 'd2') => {
    const one = await makeStudent({ nim, name: 'Dua Program', jurusan: 'FBS', level: 'd1', intakeYear: 2024, status: 'lulus', totalFee: null })
    const res = await call(app, 'POST', `/api/students/${one.profileId}/continue`, { cookie, json: await lanjutBody({ level: 'd2' }) })
    expect(res.status).toBe(201)
    await db.update(studentProfiles).set(ticked).where(eq(studentProfiles.id, which === 'd1' ? one.profileId : (await res.json()).id))
  }
  await both('24FBS3001', 'd1')
  await both('24FBS3002', 'd2')
  expect((await list('?search=24FBS3001')).totals).toMatchObject({ lunas: 0, belumDiisi: 1 })
  expect((await list('?search=24FBS3002')).totals).toMatchObject({ lunas: 1, belumDiisi: 0 })
})
