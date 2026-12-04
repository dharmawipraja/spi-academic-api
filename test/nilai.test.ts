// Simpan nilai: nilai magang, the dosen penguji and nilai ujian laporan magang on the latest magang (the owner, 2026-11-28).
// What each status allows is in test/transition-table.ts; these are the field rules and what the pages read back.
import { expect, test } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { magang } from '../src/modules/magang/schema.ts'
import { enrollments } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, createUser, graduateWithNilai, lanjutBody, loginAs, makeCourse, makeDosen, makePartner, makeStudent, makeTerm, readXlsx, sheetFile, tookCourse, upload } from './helpers.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])

// Back from the tempat magang with the laporan in: Kembali, then Unggah laporan akhir
async function withLaporan(nim: string, supervisorId?: string) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: supervisorId ?? (await makeDosen()).id })
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  return s
}
const save = async (studentProfileId: string, json: object) => call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app), json: { studentProfileId, ...json } })

test('nilai are saved field by field, read back on the student, and each change is audited once', async () => {
  const s = await withLaporan('24FBS1001')
  const penguji = await makeDosen({ name: 'Bu Sari' })
  const first = await save(s.profileId, { magangScore: 80 })
  expect([first.status, await first.json()]).toEqual([200, { magangScore: 80, examiner: null, ujianLaporanScore: null }])
  // Only the fields sent change; two decimals are kept
  expect(await (await save(s.profileId, { examinerId: penguji.id, ujianLaporanScore: 76.25 })).json()).toEqual({ magangScore: 80, examiner: { id: penguji.id, name: 'Bu Sari' }, ujianLaporanScore: 76.25 })
  const student = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(student.magang).toMatchObject({ magangScore: 80, examiner: { id: penguji.id, name: 'Bu Sari' }, ujianLaporanScore: 76.25 })
  // Who entered each one and when stays with it
  const [m] = await db.select().from(magang).where(eq(magang.studentProfileId, s.profileId))
  expect(m.magangScoredById).not.toBeNull()
  expect(m.ujianLaporanScoredAt).not.toBeNull()
  // The same values again change nothing and write no audit row
  expect((await save(s.profileId, { magangScore: 80 })).status).toBe(200)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.nilai_saved')).orderBy(auditLogs.id)
  expect(logs.map((l) => [l.before, l.after])).toEqual([
    [{ magangScore: null }, { magangId: m.id, magangScore: 80 }],
    [{ examinerId: null, ujianLaporanScore: null }, { magangId: m.id, examinerId: penguji.id, ujianLaporanScore: 76.25 }],
  ])
  // Riwayat perubahan names the dosen penguji
  const changes = await (await call(app, 'GET', `/api/students/${s.profileId}/changes`, { cookie: await cookieFor(app) })).json()
  expect(changes.items.find((c: { action: string }) => c.action === 'magang.nilai_saved').changes).toEqual(expect.arrayContaining([{ field: 'examinerId', from: null, to: 'Bu Sari' }]))
})

test('a nilai is 0 to 100 with at most two decimals, and the penguji is an active dosen', async () => {
  const s = await withLaporan('24FBS1001')
  for (const magangScore of [-1, 100.5, 70.125, '80']) expect((await save(s.profileId, { magangScore })).status, String(magangScore)).toBe(422)
  for (const magangScore of [0, 100, 54.99]) expect((await save(s.profileId, { magangScore })).status, String(magangScore)).toBe(200)
  const staf = await createUser({ roles: ['staf_akademik'], name: 'Bu Staf' })
  const wrong = await save(s.profileId, { examinerId: staf.id })
  expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, 'NOT_A_LECTURER'])
  const off = await makeDosen({ name: 'Pak Lama', isActive: false })
  expect((await save(s.profileId, { examinerId: off.id })).status).toBe(400)
  // The body takes only its own fields
  expect((await save(s.profileId, { magangScore: 80, supervisorId: off.id })).status).toBe(422)
})

test('the penguji stays while a nilai ujian laporan magang needs one; emptied together it goes', async () => {
  const s = await withLaporan('24FBS1001')
  const penguji = await makeDosen()
  expect((await save(s.profileId, { examinerId: penguji.id, ujianLaporanScore: 70 })).status).toBe(200)
  const gone = await save(s.profileId, { examinerId: null })
  expect([gone.status, (await gone.json()).error]).toEqual([409, { code: 'PENGUJI_BELUM_ADA', message: 'Pilih dosen penguji dulu, lalu isi nilai ujian laporan magang.' }])
  expect(await (await save(s.profileId, { examinerId: null, ujianLaporanScore: null })).json()).toEqual({ magangScore: null, examiner: null, ujianLaporanScore: null })
  const [m] = await db.select().from(magang).where(eq(magang.studentProfileId, s.profileId))
  expect([m.ujianLaporanScoredById, m.ujianLaporanScoredAt]).toEqual([null, null])
})

test('only Staf Akademik saves nilai, and an unknown student is not found', async () => {
  const s = await withLaporan('24FBS1001')
  for (const role of ['dosen', 'pimpinan', 'admin_sistem'] as const) {
    expect((await call(app, 'PATCH', '/api/magang/nilai', { cookie: await cookieFor(app, role), json: { studentProfileId: s.profileId, magangScore: 80 } })).status, role).toBe(403)
  }
  expect((await save('00000000-0000-4000-8000-000000000000', { magangScore: 80 })).status).toBe(404)
})

test('a dosen sees the students they grade and gives only their own nilai: pembimbing the magang, penguji the tugas akhir', async () => {
  const pembimbing = await makeDosen({ name: 'Pak Budi' })
  const penguji = await makeDosen({ name: 'Bu Sari' })
  const other = await makeDosen({ name: 'Pak Lain' })
  const graded = await withLaporan('24FBS1001', pembimbing.id)
  const todo = await withLaporan('24FBS1002', pembimbing.id)
  // Still on magang: nothing to grade yet, so not listed
  await makeStudent({ nim: '24FBS1003', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: pembimbing.id })
  expect((await save(graded.profileId, { magangScore: 70, examinerId: penguji.id })).status).toBe(200)
  expect((await save(todo.profileId, { examinerId: penguji.id })).status).toBe(200)
  const [asPembimbing, asPenguji, asOther] = [await loginAs(app, pembimbing), await loginAs(app, penguji), await loginAs(app, other)]
  const list = async (cookie: string) => (await call(app, 'GET', '/api/me/nilai-students', { cookie })).json()

  // The ones still missing this dosen's nilai first
  const mine = await list(asPembimbing)
  expect([mine.total, mine.items.map((i: { nim: string }) => i.nim)]).toEqual([2, ['24FBS1002', '24FBS1001']])
  // Pembimbing and penguji both get the laporan, as a download through the API (owner, 2026-12-04)
  expect(mine.items[1]).toMatchObject({ pembimbing: true, penguji: false, laporan: { url: `/api/me/nilai-students/${graded.profileId}/laporan` }, tugasAkhir: null, magangScore: 70, ujianLaporanScore: null })
  const examined = await list(asPenguji)
  expect(examined.items[0]).toMatchObject({ pembimbing: false, penguji: true, laporan: { url: `/api/me/nilai-students/${examined.items[0].id}/laporan` } })
  expect((await list(asOther)).items).toEqual([])
  const download = (cookie: string, id: string, doc = 'laporan') => call(app, 'GET', `/api/me/nilai-students/${id}/${doc}`, { cookie })
  for (const cookie of [asPembimbing, asPenguji]) {
    const res = await download(cookie, todo.profileId)
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-disposition')]).toEqual([200, 'application/pdf', expect.stringMatching(/^attachment; filename\*=UTF-8''24FBS1002%20-%20.*Laporan%20akhir\.pdf$/)])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF)
  }
  // Another dosen's student, a document not in yet, or staff on the dosen route: not found or refused
  expect((await download(asOther, todo.profileId)).status).toBe(404)
  expect((await download(asPembimbing, todo.profileId, 'tugas-akhir')).status).toBe(404)
  expect((await download(await cookieFor(app), todo.profileId)).status).toBe(403)

  const give = (cookie: string, json: object) => call(app, 'PATCH', '/api/me/nilai', { cookie, json: { studentProfileId: todo.profileId, ...json } })
  expect(await (await give(asPembimbing, { magangScore: 81.5 })).json()).toMatchObject({ magangScore: 81.5, ujianLaporanScore: null })
  expect(await (await give(asPenguji, { ujianLaporanScore: 77 })).json()).toMatchObject({ magangScore: 81.5, ujianLaporanScore: 77 })
  // Not their part, or not their student: not found, and nothing changes
  for (const [cookie, json] of [[asPembimbing, { ujianLaporanScore: 10 }], [asPenguji, { magangScore: 10 }], [asOther, { magangScore: 10 }]] as const) {
    expect((await give(cookie, json)).status).toBe(404)
  }
  // Only Staf Akademik picks the penguji
  expect((await give(asPembimbing, { examinerId: other.id })).status).toBe(422)
  // A body with no nilai reads nothing of a student who isn't theirs either
  const peek = await give(asOther, {})
  expect([peek.status, (await peek.json()).error.code]).toEqual([404, 'STUDENT_NOT_FOUND'])
  const [m] = await db.select().from(magang).where(eq(magang.studentProfileId, todo.profileId))
  expect([m.magangScore, m.ujianLaporanScore, m.magangScoredById, m.ujianLaporanScoredById]).toEqual(['81.50', '77.00', pembimbing.id, penguji.id])

  // Once Lulus the student leaves the list, and the nilai are locked for the dosen too
  await graduateWithNilai(app, graded.profileId)
  expect((await list(asPembimbing)).items.map((i: { nim: string }) => i.nim)).toEqual(['24FBS1002'])
  const locked = await call(app, 'PATCH', '/api/me/nilai', { cookie: asPembimbing, json: { studentProfileId: graded.profileId, magangScore: 90 } })
  expect([locked.status, (await locked.json()).error.code]).toEqual([409, 'NILAI_TERKUNCI'])
})

test('the Nilai filter finds students back from magang with a nilai missing, one at 0, or both passed, with its counts', async () => {
  const missing = await withLaporan('24FBS1001')
  const failed = await withLaporan('24FBS1002')
  const passed = await withLaporan('24FBS1003')
  const penguji = (await makeDosen()).id
  expect((await save(failed.profileId, { magangScore: 80, examinerId: penguji, ujianLaporanScore: 0 })).status).toBe(200)
  expect((await save(passed.profileId, { magangScore: 30, examinerId: penguji, ujianLaporanScore: 30 })).status).toBe(200)
  expect((await save(missing.profileId, { magangScore: 90 })).status).toBe(200)
  const page = async (query: string) => (await call(app, 'GET', `/api/students?${query}`, { cookie: await cookieFor(app) })).json()
  const ids = async (query: string) => (await page(query)).items.map((i: { id: string }) => i.id)
  expect(await ids('nilai=belum')).toEqual([missing.profileId])
  expect(await ids('nilai=gagal')).toEqual([failed.profileId])
  expect(await ids('nilai=lulus')).toEqual([passed.profileId])
  expect((await page('')).facets.nilai).toEqual([{ value: 'belum', count: 1 }, { value: 'gagal', count: 1 }, { value: 'lulus', count: 1 }])
  // Back without the laporan: the nilai ujian laporan magang can't be given yet, so a passed nilai magang is all there is
  const back = await makeStudent({ nim: '24FBS1004', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await call(app, 'POST', '/api/magang/return', { cookie: await cookieFor(app), json: { target: { ids: [back.profileId] } } })).status).toBe(200)
  expect(await ids('nilai=belum')).toContain(back.profileId)
  expect((await save(back.profileId, { magangScore: 70 })).status).toBe(200)
  expect(await ids('nilai=lulus')).toEqual(expect.arrayContaining([back.profileId, passed.profileId]))
})

// Luluskan also needs every mata kuliah passed (2026-11-29): the Nilai filter, the dashboard's siap diluluskan count with
// it, and the student's own answers read the same check
test('the Nilai filter and the student\'s courseGaps count a mata kuliah final that is 0 or missing', async () => {
  const s = await withLaporan('24FBS1001')
  expect((await save(s.profileId, { magangScore: 80, examinerId: (await makeDosen()).id, ujianLaporanScore: 80 })).status).toBe(200)
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const row = await tookCourse(s.profileId, { courseId: (await makeCourse('MK101')).id, termId: term.id, score: 0 })
  const cookie = await cookieFor(app)
  const ids = async (query: string) => (await (await call(app, 'GET', `/api/students?${query}`, { cookie })).json()).items.map((i: { id: string }) => i.id)
  const gaps = async () => (await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie })).json()).courseGaps
  const setScore = (v: string | null) => db.update(enrollments).set({ scoreKehadiran: v, scoreTugas: v, scoreSikap: v, scorePraktik: v, scoreUjian: v }).where(eq(enrollments.id, row.enrollmentId))
  expect(await ids('nilai=gagal')).toEqual([s.profileId])
  expect(await gaps()).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: 0 }])
  await setScore(null)
  expect(await ids('nilai=belum')).toEqual([s.profileId])
  expect(await gaps()).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: null }])
  await setScore('80')
  expect(await ids('nilai=lulus')).toEqual([s.profileId])
  expect(await gaps()).toEqual([])
})

const HEAD = ['NIM', 'Program', 'Nilai magang', 'Dosen penguji laporan magang', 'Nilai ujian laporan magang', 'Nilai tugas akhir']
const importNilai = async (file: File, dryRun = false) => upload(app, `/api/magang/nilai/import${dryRun ? '?dryRun=1' : ''}`, { cookie: await cookieFor(app), file })

test('the nilai import checks every row, then writes all or none; an empty cell leaves the value as it is', async () => {
  const a = await withLaporan('24FBS1001')
  const b = await withLaporan('24FBS1002')
  // Back from magang without the laporan: a nilai magang fits, a nilai ujian laporan magang doesn't
  const back = await makeStudent({ nim: '24FBS1003', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await call(app, 'POST', '/api/magang/return', { cookie: await cookieFor(app), json: { target: { ids: [back.profileId] } } })).status).toBe(200)
  await makeDosen({ name: 'Ibu Made Sari' })
  await makeDosen({ name: 'Pak Lama', isActive: false })
  expect((await save(b.profileId, { magangScore: 70 })).status).toBe(200)

  const bad = await sheetFile([HEAD,
    ['24FBS1001', 'D1', '101', null, null],
    ['24FBS1001', 'D2', '80', null, null],
    ['24FBS1002', 'D1', null, 'Pak Lama', '80'],
    ['24FBS1003', 'D1', null, 'Ibu Made Sari', '75'],
    ['24FBS1002', 'D1', null, null, null],
  ])
  const res = await importNilai(bad)
  expect(res.status).toBe(422)
  expect((await res.json()).error.details.errors).toEqual([
    { row: 2, column: 'Nilai magang', message: 'Nilai harus angka 0 sampai 100, paling banyak dua angka di belakang koma' },
    { row: 3, column: 'NIM', message: 'Tidak ada mahasiswa 24FBS1001 di program D2' },
    { row: 4, column: 'Dosen penguji laporan magang', message: 'Dosen Pak Lama tidak aktif. Minta Admin Sistem mengaktifkannya, atau tulis dosen penguji lain, lalu impor lagi.' },
    { row: 6, column: 'NIM', message: 'NIM 24FBS1002 D1 muncul lebih dari sekali' },
    { row: 6, column: 'Nilai magang', message: 'Baris ini tidak berisi nilai atau dosen penguji' },
  ])
  // The rules of Simpan nilai name their row too, and nothing is written
  const refused = await importNilai(await sheetFile([HEAD, ['24FBS1001', 'D1', '80', null, null], ['24FBS1003', 'D1', null, 'Ibu Made Sari', '75']]))
  expect((await refused.json()).error.details.errors).toEqual([{ row: 3, message: 'Laporan akhirnya belum diterima. Unggah laporan akhir dulu, lalu isi nilai ujian laporan magang.' }])
  expect((await db.select().from(magang).where(eq(magang.studentProfileId, a.profileId)))[0].magangScore).toBeNull()

  const good = await sheetFile([HEAD, ['24FBS1001', 'd1', '82,5', 'ibu made  sari', '78'], ['24FBS1002', 'D1', null, 'Ibu Made Sari', '60'], ['24FBS1003', 'D1', '40', null, null]])
  // A check writes nothing and says how many would go in
  expect(await (await importNilai(good, true)).json()).toEqual({ imported: 3 })
  expect((await db.select().from(magang).where(eq(magang.studentProfileId, a.profileId)))[0].magangScore).toBeNull()
  expect(await (await importNilai(good)).json()).toEqual({ imported: 3 })
  const scores = async (id: string) => { const [m] = await db.select().from(magang).where(eq(magang.studentProfileId, id)); return [m.magangScore, m.ujianLaporanScore] }
  expect(await scores(a.profileId)).toEqual(['82.50', '78.00'])
  // b's nilai magang stays: its cell was empty
  expect(await scores(b.profileId)).toEqual(['70.00', '60.00'])
  expect(await scores(back.profileId)).toEqual(['40.00', null])
  // Each row is audited as a Simpan nilai
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.nilai_saved'))).toHaveLength(4)
})

test('the nilai template downloads with its columns, and only Staf Akademik imports', async () => {
  const res = await call(app, 'GET', '/api/magang/nilai/import-template', { cookie: await cookieFor(app) })
  expect((await readXlsx(res))[0]).toEqual(HEAD)
  expect((await upload(app, '/api/magang/nilai/import', { cookie: await cookieFor(app, 'dosen'), file: await sheetFile([HEAD]) })).status).toBe(403)
})

// A D3 entry with no magang of its own counts the one of its D2 entry (latest_magang, SPI 2026-12-01)
// With `lulus` the D2 is graduated (Luluskan) before it goes on to D3
async function d2ToD3(o: { supervisorId?: string; lulus?: boolean } = {}) {
  const d2 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd2', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: o.supervisorId ?? (await makeDosen()).id })
  const body = new FormData()
  body.set('studentProfileId', d2.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  if (o.lulus) await graduateWithNilai(app, d2.profileId)
  const res = await call(app, 'POST', `/api/students/${d2.profileId}/continue`, { cookie: await cookieFor(app), json: await lanjutBody({ level: 'd3' }) })
  expect(res.status).toBe(201)
  return { d2: d2.profileId, d3: ((await res.json()) as { id: string }).id }
}

test('a D3 entry gives nilai on the magang carried from its D2 entry', async () => {
  const { d2, d3 } = await d2ToD3()
  const res = await save(d3, { magangScore: 80 })
  expect([res.status, await res.json()]).toEqual([200, { magangScore: 80, examiner: null, ujianLaporanScore: null }])
  const [m] = await db.select().from(magang).where(eq(magang.studentProfileId, d2))
  expect(m.magangScore).toBe('80.00')
  expect(await db.select().from(magang).where(eq(magang.studentProfileId, d3))).toEqual([])
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'magang.nilai_saved'))
  expect([log.entityId, log.after]).toEqual([d3, { magangId: m.id, magangScore: 80 }])
  // The laporan came with the magang, so the penguji's nilai fits too, and the D3 page reads them back
  expect((await save(d3, { examinerId: (await makeDosen()).id, ujianLaporanScore: 70 })).status).toBe(200)
  expect((await (await call(app, 'GET', `/api/students/${d3}`, { cookie: await cookieFor(app) })).json()).magang).toMatchObject({ magangScore: 80, ujianLaporanScore: 70 })
})

test('the D2 entry after Naik program is still locked', async () => {
  const { d2 } = await d2ToD3()
  const res = await save(d2, { magangScore: 80 })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'NILAI_TERKUNCI', message: 'Sudah Naik program. Isi nilai di data programnya yang baru.' }])
})

test('a Lulus D2\'s nilai stay locked on its D3: staff, the D2-era pembimbing and the import are refused', async () => {
  const pembimbing = await makeDosen({ name: 'Pak Budi' })
  const { d2, d3 } = await d2ToD3({ supervisorId: pembimbing.id, lulus: true })
  const [was] = await db.select().from(magang).where(eq(magang.studentProfileId, d2))
  const locked = { code: 'NILAI_TERKUNCI', message: 'Nilai magang ini milik program D2 yang sudah Lulus, jadi tidak diubah lagi.' }
  const staff = await save(d3, { magangScore: 60 })
  expect([staff.status, (await staff.json()).error]).toEqual([409, locked])
  const dosen = await call(app, 'PATCH', '/api/me/nilai', { cookie: await loginAs(app, pembimbing), json: { studentProfileId: d3, magangScore: 60 } })
  expect([dosen.status, (await dosen.json()).error]).toEqual([409, locked])
  const imported = await importNilai(await sheetFile([HEAD, ['24FBS1001', 'D3', '60', null, null]]))
  expect([imported.status, (await imported.json()).error.details.errors]).toEqual([422, [{ row: 2, message: locked.message }]])
  expect((await db.select().from(magang).where(eq(magang.studentProfileId, d2)))[0]).toEqual(was)
})
