// Nilai sebelum sistem (spec 2026-12-06-template-spi §6): nilai mata kuliah a student earned before the app, per program
// entry, imported from Excel for the transkrip; refused where a kelas kuliah of the chain has a nilai, locked by Lulus
import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { priorCourseGrades, studentProfiles } from '../src/modules/students/schema.ts'
import { transkripOf } from '../src/modules/students/transkrip.ts'
import { call, cookieFor, readXlsx, graduateWithNilai, makeCourse, makeDosen, makePartner, makeStudent, makeTerm, sheetFile, tookCourse, upload } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()
const HEADER = ['NIM', 'Program', 'Kode mata kuliah', 'Semester', 'Nilai']
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])

const importRows = async (rows: (string | number | null)[][], cookie?: string, dryRun = false) =>
  upload(app, `/api/students/prior-grades/import${dryRun ? '?dryRun=1' : ''}`, { cookie: cookie ?? await cookieFor(app), file: await sheetFile([HEADER, ...rows]) })
const list = async (id: string, cookie?: string) => call(app, 'GET', `/api/students/${id}/prior-grades`, { cookie: cookie ?? await cookieFor(app) })
const remove = async (id: string, gradeId: string) => call(app, 'DELETE', `/api/students/${id}/prior-grades/${gradeId}`, { cookie: await cookieFor(app) })
const importErrors = async (res: Response) => {
  expect(res.status).toBe(422)
  return ((await res.json()) as { error: { details: { errors: { row: number; column?: string; message: string }[] } } }).error.details.errors
}
const errorCode = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code]

test('imports one row per course and updates on re-import', async () => {
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCourse('MK01', 4)
  // A check writes nothing
  expect(await (await importRows([['24FBS3001', 'D3', 'MK01', 1, 82.5]], undefined, true)).json()).toEqual({ imported: 1 })
  expect((await (await list(s.profileId)).json()).items).toEqual([])

  const res = await importRows([['24FBS3001', 'D3', 'mk01', 1, 82.5]])
  expect([res.status, await res.json()]).toEqual([200, { imported: 1 }])
  const first = await (await list(s.profileId)).json()
  expect(first.items).toEqual([{ id: expect.any(String), code: 'MK01', name: 'Mata Kuliah MK01', nameIndonesian: null, semester: 1, sks: 4, score: 82.5, used: true, locked: false }])

  expect((await importRows([['24FBS3001', 'D3', 'MK01', 2, '90']])).status).toBe(200)
  const again = await (await list(s.profileId)).json()
  expect(again.items).toEqual([{ ...first.items[0], semester: 2, score: 90 }])
  // One audit row per imported row, on its entry, with what it replaced (audit 2026-12-08)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.prior_grades_imported')).orderBy(auditLogs.createdAt)
  expect(logs.map((l) => [l.entityType, l.entityId, l.before, l.after])).toEqual([
    ['student', s.profileId, {}, { code: 'MK01', semester: 1, sks: 4, score: 82.5 }],
    ['student', s.profileId, { semester: 1, sks: 4, score: 82.5 }, { code: 'MK01', semester: 2, sks: 4, score: 90 }],
  ])
  // Riwayat lists both, naming the course even where it didn't change
  const riwayat = await (await call(app, 'GET', `/api/students/${s.profileId}/changes`, { cookie: await cookieFor(app) })).json()
  expect(riwayat.items.filter((i: { action: string }) => i.action === 'student.prior_grades_imported').map((i: { changes: unknown }) => i.changes)).toEqual([
    [{ field: 'code', from: null, to: 'MK01' }, { field: 'score', from: 82.5, to: 90 }, { field: 'semester', from: 1, to: 2 }],
    [{ field: 'sks', from: null, to: 4 }, { field: 'code', from: null, to: 'MK01' }, { field: 'score', from: null, to: 82.5 }, { field: 'semester', from: null, to: 1 }],
  ])
})

test('refuses a semester with no kuliah (owner, 2026-12-08)', async () => {
  await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeStudent({ nim: '24FBS3002', jurusan: 'FBS', level: 'd1' })
  await makeCourse('MK01')
  expect(await importErrors(await importRows([['24FBS3001', 'D3', 'MK01', 3, 80], ['24FBS3001', 'D3', 'MK01', 6, 80], ['24FBS3002', 'D1', 'MK01', 2, 80]]))).toEqual([
    { row: 2, column: 'Semester', message: 'Semester 3 D3 adalah semester magang, tanpa mata kuliah' },
    { row: 3, column: 'NIM', message: 'NIM 24FBS3001 D3 MK01 muncul lebih dari sekali' },
    { row: 3, column: 'Semester', message: 'Semester 6 D3 adalah semester tugas akhir, tanpa mata kuliah' },
    { row: 4, column: 'Semester', message: 'Semester 2 D1 adalah semester magang, tanpa mata kuliah' },
  ])
})

// SAK-24: a percent cell (85% is 0.85 in the file) is refused, not saved as 0.85
test('refuses a nilai formatted as percent', async () => {
  await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCourse('MK01')
  const res = await upload(app, '/api/students/prior-grades/import', { cookie: await cookieFor(app), file: await sheetFile([HEADER, ['24FBS3001', 'D3', 'MK01', 1, 0.85]], 'nilai.xlsx', [[2, 5]]) })
  expect(await importErrors(res)).toEqual([{ row: 2, column: 'Nilai', message: 'Sel ini berformat persen, jadi Excel menyimpan 85% sebagai 0,85. Ketik angkanya tanpa tanda %.' }])
})

test('refuses a nilai of 0, which no Lulus program can have', async () => {
  await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCourse('MK01')
  expect(await importErrors(await importRows([['24FBS3001', 'D3', 'MK01', 1, 0]])))
    .toEqual([{ row: 2, column: 'Nilai', message: 'Nilai harus di atas 0.' }])
})

test('refuses a course that already has a nilai in a kelas kuliah of the chain', async () => {
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  const mk01 = await makeCourse('MK01')
  const mk02 = await makeCourse('MK02')
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  await tookCourse(s.profileId, { courseId: mk01.id, termId: term.id, score: 80 })
  // A class row with no final yet is no nilai
  await tookCourse(s.profileId, { courseId: mk02.id, termId: term.id, score: null })
  expect(await importErrors(await importRows([['24FBS3001', 'D3', 'MK01', 1, 75]])))
    .toEqual([{ row: 2, column: 'Kode mata kuliah', message: 'Mata kuliah ini sudah punya nilai di sistem' }])
  expect((await importRows([['24FBS3001', 'D3', 'MK02', 1, 75]])).status).toBe(200)
})

test('refuses a semester outside the level', async () => {
  await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCourse('MK01')
  const errors = await importErrors(await importRows([['24FBS1001', 'D1', 'MK01', 3, 75]]))
  expect(errors).toEqual([{ row: 2, column: 'Semester', message: expect.any(String) }])
})

test('refuses an unknown course and an unknown NIM+Program', async () => {
  await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCourse('MK01')
  expect(await importErrors(await importRows([
    ['24FBS3001', 'D3', 'XX99', 1, 75],
    ['24FBS3001', 'D1', 'MK01', 1, 75],
    // Nilai is required here, and one entry and course once per file
    ['24FBS3001', 'D3', 'MK01', 1, null],
    ['24FBS3001', 'D3', 'MK01', 1, 70],
    ['24FBS3001', 'D3', 'MK01', 1, 71],
  ]))).toEqual([
    { row: 2, column: 'Kode mata kuliah', message: expect.any(String) },
    { row: 3, column: 'NIM', message: 'Tidak ada mahasiswa 24FBS3001 di program D1' },
    { row: 4, column: 'Nilai', message: expect.any(String) },
    { row: 6, column: 'NIM', message: expect.any(String) },
  ])
})

test('Hapus locked once Lulus; the import stays open until a No Sertifikat', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id, totalFee: 20_000_000, outstandingBalance: 0 })
  await makeCourse('MK01')
  expect((await importRows([['24FBS1001', 'D1', 'MK01', 1, 80]])).status).toBe(200)
  const [grade] = (await (await list(s.profileId)).json()).items
  const body = new FormData()
  body.set('studentProfileId', s.profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  expect((await app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })).status).toBe(200)
  await graduateWithNilai(app, s.profileId)

  // The import still takes it while the transkrip has no No Sertifikat (SAK-70); the download test covers the number
  expect((await importRows([['24FBS1001', 'D1', 'MK01', 1, 80]])).status).toBe(200)
  expect(await errorCode(await remove(s.profileId, grade.id))).toEqual([409, 'NILAI_TERKUNCI'])
  // The page leaves Hapus off it now (SAK-51)
  expect((await (await list(s.profileId)).json()).items).toEqual([{ ...grade, locked: true }])

  expect((await call(app, 'POST', '/api/magang/lulus/undo', { cookie: await cookieFor(app), json: { ids: [s.profileId] } })).status).toBe(200)
  const res = await remove(s.profileId, grade.id)
  expect([res.status, await res.json()]).toEqual([200, { items: [] }])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.prior_grade_deleted')))
  expect([log.entityType, log.entityId]).toEqual(['student', s.profileId])
  // after has the same keys, empty, so Riwayat's diff has something to walk
  expect(log.after).toEqual({ code: null, semester: null, sks: null, score: null })
  const page = await (await call(app, 'GET', '/api/audit-logs?action=student.prior_grade_deleted', { cookie: await cookieFor(app, 'admin_sistem') })).json()
  expect(page.items[0].before).toMatchObject({ code: grade.code })
  // Another entry's grade id is not found under this one
  expect((await remove(s.profileId, grade.id)).status).toBe(404)
})

test('the template has the five columns', async () => {
  const res = await call(app, 'GET', '/api/students/prior-grades/import-template', { cookie: await cookieFor(app) })
  expect(res.status).toBe(200)
  expect((await readXlsx(res))[0]).toEqual(HEADER)
})

test('pimpinan reads, cannot import', async () => {
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  const pimpinan = await cookieFor(app, 'pimpinan')
  expect((await list(s.profileId, pimpinan)).status).toBe(200)
  expect((await importRows([['24FBS3001', 'D3', 'MK01', 1, 75]], pimpinan)).status).toBe(403)
})

test('a nilai sebelum sistem on the newer entry keeps Urungkan lanjut program waiting, and the list covers the chain', async () => {
  const d1 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2025-08-01', intakeYear: 2024 })
  const d2 = await makeStudent({ nim: '24FBS1001', userId: d1.userId, jurusan: 'FBS', level: 'd2', statusSince: '2025-09-01', intakeYear: 2025 })
  await db.update(studentProfiles).set({ previousProfileId: d1.profileId }).where(eq(studentProfiles.id, d2.profileId))
  await makeCourse('MK01')
  await makeCourse('MK02')
  // The D1 entry is Lulus: with no No Sertifikat yet it still takes nilai (SAK-70); with one its own row is locked, the D2 one isn't
  expect((await importRows([['24FBS1001', 'D1', 'MK01', 1, 80]], undefined, true)).status).toBe(200)
  await db.update(studentProfiles).set({ certificateNumber: 1 }).where(eq(studentProfiles.id, d1.profileId))
  expect(await errorCode(await importRows([['24FBS1001', 'D1', 'MK01', 1, 80]]))).toEqual([409, 'NILAI_TERKUNCI'])
  expect((await importRows([['24FBS1001', 'D2', 'MK02', 2, 80]])).status).toBe(200)
  expect(await errorCode(await call(app, 'POST', `/api/students/${d2.profileId}/cancel-continue`, { cookie: await cookieFor(app) }))).toEqual([409, 'CONTINUE_IN_USE'])
  await db.insert(priorCourseGrades).values({ studentProfileId: d1.profileId, courseId: (await makeCourse('MK03')).id, semester: 1, sks: 3, score: '70' })
  // D2's list holds D1's row too, as the transkrip counts it; D1's holds only its own
  expect((await (await list(d2.profileId)).json()).items.map((i: { code: string }) => i.code)).toEqual(['MK03', 'MK02'])
  expect((await (await list(d1.profileId)).json()).items.map((i: { code: string }) => i.code)).toEqual(['MK03'])
})

// The student page marks a row the transkrip doesn't use and leaves Hapus off a row a Lulus entry locks (SAK-51)
test('each row says whether the transkrip uses it and whether a Lulus entry locks it', async () => {
  const d1 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2025-08-01', intakeYear: 2024 })
  const d2 = await makeStudent({ nim: '24FBS1001', userId: d1.userId, jurusan: 'FBS', level: 'd2', statusSince: '2025-09-01', intakeYear: 2025 })
  await db.update(studentProfiles).set({ previousProfileId: d1.profileId }).where(eq(studentProfiles.id, d2.profileId))
  const [mk2, mk3, mk4, mk5] = [await makeCourse('MK02'), await makeCourse('MK03'), await makeCourse('MK04'), await makeCourse('MK05')]
  const prior = (profileId: string, courseId: string, score: string) => ({ studentProfileId: profileId, courseId, semester: 1, sks: 2, score })
  await db.insert(priorCourseGrades).values([
    prior(d1.profileId, mk3.id, '70'), prior(d2.profileId, mk2.id, '80'), prior(d2.profileId, mk4.id, '85'),
    // MK05 on both entries: the transkrip takes the nearer one, D2's
    prior(d1.profileId, mk5.id, '60'), prior(d2.profileId, mk5.id, '75'),
  ])
  // MK04 imported while its class row had no final; the dosen grades it later, and the class row wins
  await tookCourse(d2.profileId, { courseId: mk4.id, termId: (await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })).id, score: 70 })

  const items = (await (await list(d2.profileId)).json()).items as { code: string; score: number; used: boolean; locked: boolean }[]
  expect(items.map((i) => [i.code, i.score, i.used, i.locked]).sort()).toEqual([
    ['MK02', 80, true, false], ['MK03', 70, true, true], ['MK04', 85, false, false], ['MK05', 60, false, true], ['MK05', 75, true, false],
  ])
  // The same rows the transkrip prints
  const printed = (await transkripOf(db, d2.profileId)).rows.filter((r) => r.source === 'sebelum_sistem').map((r) => `${r.name} ${Number(r.angka)}`)
  expect(printed.sort()).toEqual(items.filter((i) => i.used).map((i) => `Mata Kuliah ${i.code} ${i.score}`).sort())
  // On the Lulus D1's own page every row is locked
  expect(((await (await list(d1.profileId)).json()).items as { locked: boolean }[]).every((i) => i.locked)).toBe(true)
})

test('the Program cell takes D1, D2 or D3 in any case and spacing, and the NIM any case', async () => {
  await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCourse('MK01')
  expect(await importErrors(await importRows([
    ['24fbs3001', ' d3 ', 'MK01', 1, 75],
    ['24FBS3001', 'S1', 'MK01', 2, 75],
  ]))).toEqual([{ row: 3, column: 'Program', message: 'Program harus D1, D2 atau D3' }])
})
