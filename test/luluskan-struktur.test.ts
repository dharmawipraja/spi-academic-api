// Luluskan on SPI's program structure: the D3 tugas akhir, every
// kurikulum semester from the first one taken here, a magang carried from D2 to D3, and the tugas akhir day deciding the
// D3 gelombang
import { expect, test } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { examGrades, magang } from '../src/modules/magang/schema.ts'
import { kurikulumMissingSql, missingKurikulumSemesters } from '../src/modules/offerings/nilai-math.ts'
import { priorCourseGrades, studentProfiles } from '../src/modules/students/schema.ts'
import { transkripOf } from '../src/modules/students/transkrip.ts'
import type { Level } from '../src/types.ts'
import { call, cookieFor, jurusanId, lanjutBody, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, profileOf, sheetFile, tookCourse, upload, brokenRules } from './helpers.ts'
import { gradeAll, makeRound, passNilai, passTugasAkhir } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const post = async (path: string, json: unknown) => call(app, 'POST', path, { cookie: await cookieFor(app), json })
const luluskan = async (id: string) => (await (await post('/api/magang/luluskan', { target: { ids: [id] } })).json()) as { changedIds: string[]; skipped: { reason: string; message: string }[] }
const skipOf = async (id: string) => (await luluskan(id)).skipped.map((s) => [s.reason, s.message])
const uploadLaporan = async (studentProfileId: string, returnedOn?: string) => {
  const body = new FormData()
  body.set('studentProfileId', studentProfileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  if (returnedOn) body.set('returnedOn', returnedOn)
  return app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: await cookieFor(app) }, body })
}

// Back from magang with the laporan in and its nilai ujian laporan magang passed; a D3 also its tugas akhir passed unless `ta` is false. Lunas.
async function back(nim: string, level: Level, o: { ta?: boolean; returnedOn?: string } = {}) {
  const s = await makeStudent({ nim, jurusan: 'FBS', level, status: 'training', statusSince: '2026-02-01', ojtPartnerId: (await makePartner()).id, supervisorId: (await makeDosen()).id })
  expect((await uploadLaporan(s.profileId, o.returnedOn)).status).toBe(200)
  await passNilai(s.profileId)
  if (level === 'd3' && o.ta !== false) await passTugasAkhir(s.profileId)
  return s
}
// Passed classes, one per semester, each in its own closed term
let year = 2020
async function classes(profileId: string, semesters: number[]) {
  for (const semester of semesters) {
    const term = await makeTerm({ academicYear: year++, kind: 'ganjil', closed: true })
    await tookCourse(profileId, { courseId: (await makeCourse(`C${year}${semester}`)).id, termId: term.id, score: 80, semester })
  }
}
const kurikulum = async (level: Level, semesters: number[]) => {
  for (const semester of semesters) await makePackage({ jurusan: 'FBS', level, semester, courseIds: [(await makeCourse(`K${level.toUpperCase()}${semester}`)).id] })
}

test('a D3 back from magang is not Lulus at semester 4', async () => {
  await kurikulum('d3', [1, 2, 5])
  const s = await back('24FBS1001', 'd3')
  await classes(s.profileId, [1, 2])
  expect(await skipOf(s.profileId)).toEqual([['KURIKULUM_BELUM_SELESAI', 'Belum mengikuti perkuliahan semester 5 (kurikulum D3 FBS). Ikutkan ia di kelas kuliah semester itu, lalu luluskan.']])
  await classes(s.profileId, [5])
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
  expect(await brokenRules()).toEqual([])
})

test('several missing semesters are all named', async () => {
  await kurikulum('d3', [1, 2, 3, 5])
  const s = await back('24FBS1001', 'd3')
  await classes(s.profileId, [1])
  expect(await skipOf(s.profileId)).toEqual([['KURIKULUM_BELUM_SELESAI', 'Belum mengikuti perkuliahan semester 2, 3 dan 5 (kurikulum D3 FBS). Ikutkan ia di kelas kuliah semester itu, lalu luluskan.']])
  await classes(s.profileId, [3])
  expect(await skipOf(s.profileId)).toEqual([['KURIKULUM_BELUM_SELESAI', 'Belum mengikuti perkuliahan semester 2 dan 5 (kurikulum D3 FBS). Ikutkan ia di kelas kuliah semester itu, lalu luluskan.']])
  // The same check inside another query, against an outer column (as the transkrip embeds it)
  const rows = await db.execute<{ id: string }>(sql`select p.id from student_profiles p where ${kurikulumMissingSql(sql`p.id`)}`)
  expect([...rows].map((r) => r.id)).toEqual([s.profileId])
})

test('D3 needs its tugas akhir', async () => {
  const s = await back('24FBS1001', 'd3', { ta: false })
  expect(await skipOf(s.profileId)).toEqual([['TUGAS_AKHIR_BELUM_ADA', 'Tugas akhirnya belum diterima. Unggah tugas akhir dulu, lalu luluskan.']])
  await passTugasAkhir(s.profileId)
  // One of its three dosen has no parts yet: the average waits
  await db.delete(examGrades).where(and(eq(examGrades.exam, 'tugas_akhir'), eq(examGrades.role, 'penguji_2')))
  expect(await skipOf(s.profileId)).toEqual([['NILAI_BELUM_ADA', 'Nilai tugas akhirnya belum lengkap (2 dari 3 dosen). Isi nilainya dulu, lalu luluskan.']])
  await gradeAll(s.profileId, 'tugas_akhir', 0)
  expect(await skipOf(s.profileId)).toEqual([['NILAI_TIDAK_LULUS', 'Nilai tugas akhirnya 0, jadi tidak lulus. Unggah tugas akhir yang sudah diperbaiki, lalu isi nilainya yang baru.']])
  await gradeAll(s.profileId, 'tugas_akhir', 61.5)
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
})

// Since 2026-12-02 only a chain from before the system (came from a program elsewhere, or an intake before the
// first semester run here) is checked from its first class; everyone else from semester 1
test.each([
  ['came from a D1 elsewhere', { cameFromLevel: 'd1' as const }],
  ['an intake before the first semester run here', { intakeYear: 2019 }],
])('from before the system (%s): no class rows means no kurikulum check, and only semesters from the first one taken count', async (_, before) => {
  await kurikulum('d3', [1, 2, 5, 6])
  const s = await back('24FBS1001', 'd3')
  // No semester run yet: nobody can have had classes here
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([])
  await makeTerm({ academicYear: 2020, kind: 'genap', closed: true })
  await db.update(studentProfiles).set(before).where(eq(studentProfiles.id, s.profileId))
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([])
  await classes(s.profileId, [5])
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([6])
  await classes(s.profileId, [6])
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
})

test('from before the system: a semester its nilai sebelum sistem cover counts as done (owner, 2026-12-08)', async () => {
  await kurikulum('d3', [1, 2, 5, 6])
  const s = await back('24FBS1001', 'd3')
  await makeTerm({ academicYear: 2020, kind: 'genap', closed: true })
  await db.update(studentProfiles).set({ intakeYear: 2019 }).where(eq(studentProfiles.id, s.profileId))
  // Semesters 1 and 2 before the system, imported; a failed semester-1 course retaken here, then 5 and 6
  for (const semester of [1, 2]) await db.insert(priorCourseGrades).values({ studentProfileId: s.profileId, courseId: (await makeCourse(`P${semester}`)).id, semester, sks: 2, score: '75' })
  await classes(s.profileId, [1, 5, 6])
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([])
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
})

test('an imported student of an intake run here is checked from semester 1; a semester closed without ever starting is no first run', async () => {
  await kurikulum('d3', [1, 2, 5])
  const s = await back('24FBS1001', 'd3')
  await makeTerm({ academicYear: 2020, kind: 'ganjil', closed: true })
  // The Excel import is also how a new intake comes in
  await db.update(studentProfiles).set({ fromImport: true, intakeYear: 2021 }).where(eq(studentProfiles.id, s.profileId))
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([1, 2, 5])
  // Ganjil 2018 was closed by a later Mulai without running (started_at only marks a run): 2020 is still the first
  await db.update(studentProfiles).set({ intakeYear: 2019 }).where(eq(studentProfiles.id, s.profileId))
  const skipped = await makeTerm({ academicYear: 2018, kind: 'ganjil', closed: true })
  await ownerDb.execute(sql`update terms set started_at = null where id = ${skipped.id}`)
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([])
})

test('a first semester run that is a Genap: that year\'s Reguler intake began before it (pre-system), its Non-reguler intake with it', async () => {
  await kurikulum('d3', [1, 2, 5])
  const s = await back('24FBS1001', 'd3')
  await makeTerm({ academicYear: 2020, kind: 'genap', closed: true })
  // Reguler 2020 had its semester 1 in Ganjil 2020/2021, before the app ran
  await db.update(studentProfiles).set({ intakeYear: 2020, intakeWave: 'reguler' }).where(eq(studentProfiles.id, s.profileId))
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([])
  // Non-reguler 2020 starts in Genap 2020/2021, the first run here
  await db.update(studentProfiles).set({ intakeWave: 'non_reguler' }).where(eq(studentProfiles.id, s.profileId))
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([1, 2, 5])
})

test('a student who started here needs every kurikulum semester from 1: none taken, or a first class in semester 2 (late joiner, Cuti all of semester 1)', async () => {
  await kurikulum('d3', [1, 2, 5])
  const s = await back('24FBS1001', 'd3')
  await makeTerm({ academicYear: 2019, kind: 'ganjil', closed: true })
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([1, 2, 5])
  await classes(s.profileId, [2, 5])
  expect(await skipOf(s.profileId)).toEqual([['KURIKULUM_BELUM_SELESAI', 'Belum mengikuti perkuliahan semester 1 (kurikulum D3 FBS). Ikutkan ia di kelas kuliah semester itu, lalu luluskan.']])
  await classes(s.profileId, [1])
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
})

test('an empty kurikulum semester is not required', async () => {
  await kurikulum('d3', [1])
  await makePackage({ jurusan: 'FBS', level: 'd3', semester: 5, courseIds: [] })
  // Another program's or jurusan's semester 5 is not this one's
  await makePackage({ jurusan: 'FBS', level: 'd2', semester: 5, courseIds: [(await makeCourse('D205')).id] })
  await makePackage({ jurusan: 'HK', level: 'd3', semester: 5, courseIds: [(await makeCourse('HK305')).id] })
  const s = await back('24FBS1001', 'd3')
  await classes(s.profileId, [1])
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
})

test('D2 to D3: the D2 magang counts, and the D2 entry\'s classes count by their semester', async () => {
  await kurikulum('d3', [1, 2, 5])
  const d2 = await back('24FBS1001', 'd2')
  await classes(d2.profileId, [1, 2])
  // Leaving the kelas classes on Lanjut program needs a semester under way
  await makeTerm({ academicYear: 2099, kind: 'ganjil', isActive: true })
  const res = await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))
  expect(res.status).toBe(201)
  const d3 = ((await res.json()) as { id: string }).id
  // No tugas akhir yet: the carried magang passed, so the tugas akhir is what is missing
  expect(await skipOf(d3)).toEqual([['TUGAS_AKHIR_BELUM_ADA', expect.any(String)]])
  await passTugasAkhir(d3)
  expect(await skipOf(d3)).toEqual([['KURIKULUM_BELUM_SELESAI', expect.stringContaining('semester 5 (kurikulum D3 FBS)')]])
  await classes(d3, [5])
  expect((await luluskan(d3)).changedIds).toEqual([d3])
  expect(defined(await profileOf(d3)).status).toBe('lulus')
  expect(await brokenRules()).toEqual([])
})

test('a D3 entry with a carried magang reads the D2 laporan: a new file replaces it', async () => {
  const d2 = await back('24FBS1001', 'd2')
  const res = await post(`/api/students/${d2.profileId}/continue`, await lanjutBody({ level: 'd3' }))
  const d3 = ((await res.json()) as { id: string }).id
  const preview = await call(app, 'GET', `/api/magang/laporan/preview?studentProfileId=${d3}`, { cookie: await cookieFor(app) })
  expect([preview.status, await preview.json()]).toEqual([200, { outcome: 'ganti_file', needsReturnDate: false }])
})

test('D3 joins the gelombang by its tugas akhir day', async () => {
  const round = await makeRound({ registrationClosesOn: '2026-10-31' })
  // Both laporan came in on 5 Oct 2026, before Pendaftaran tutup; the D3 tugas akhir today, after it
  const early = async (profileId: string) => db.update(magang).set({ laporanReceivedOn: '2026-10-05', laporanReceivedAt: new Date('2026-10-05T12:00:00+08:00') }).where(eq(magang.studentProfileId, profileId))
  const d3 = await back('24FBS1001', 'd3', { returnedOn: '2026-10-05' })
  const d1 = await back('24FBS1002', 'd1', { returnedOn: '2026-10-05' })
  await early(d3.profileId)
  await early(d1.profileId)
  expect((await luluskan(d3.profileId)).changedIds).toEqual([d3.profileId])
  expect((await luluskan(d1.profileId)).changedIds).toEqual([d1.profileId])
  const entries = async () => (await db.select({ id: wisudaEntries.studentProfileId, roundId: wisudaEntries.roundId }).from(wisudaEntries)).map((e) => e.id === d1.profileId ? 'd1' : 'd3').sort()
  expect(await entries()).toEqual(['d1'])
  expect(await brokenRules()).toEqual([])
  // Batal wisuda and Ikutkan wisuda lagi: it waits again, by the tugas akhir day
  const record = firstRow(await db.select({ id: wisudaRecords.id }).from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, d3.profileId)))
  const act = async (json: object) => expect((await post('/api/graduation-candidates/actions', json)).status).toBe(200)
  await act({ action: 'batal', ids: [record.id], reason: 'Sakit' })
  await act({ action: 'ikutkan_wisuda', ids: [record.id] })
  expect(await entries()).toEqual(['d1'])
  // Moving Pendaftaran tutup takes waiting students in by the tugas akhir day: not one between the two days, then this one
  const move = async (registrationClosesOn: string) => expect((await call(app, 'PATCH', `/api/graduation-rounds/${round.id}`, { cookie: await cookieFor(app), json: { registrationClosesOn } })).status).toBe(200)
  await move('2026-11-15')
  expect(await entries()).toEqual(['d1'])
  await move(witaDate(new Date()))
  expect(await entries()).toEqual(['d1', 'd3'])
  expect(await brokenRules()).toEqual([])
})

test('the student page lists the missing kurikulum semesters', async () => {
  await kurikulum('d3', [1, 2, 5])
  const s = await back('24FBS1001', 'd3')
  await classes(s.profileId, [1, 2])
  const student = await (await call(app, 'GET', `/api/students/${s.profileId}`, { cookie: await cookieFor(app) })).json()
  expect(student.kurikulumGaps).toEqual([5])
})

// SAK-94 (owner, 2026-12-13): a kurikulum semester filled only after the chain had already attended a later semester was
// empty when it went through, so Buat kelas kuliah gave it nothing there. It doesn't block Luluskan, nor count missing on
// the transkrip. A chain still before that semester when it was filled needs it as before.
test('a kurikulum semester filled after the chain went past it is not required, on Luluskan and the transkrip', async () => {
  await kurikulum('d3', [1, 5])
  const older = await back('24FBS1001', 'd3')
  const newer = await back('24FBS1002', 'd3')
  await classes(older.profileId, [1, 5])
  await classes(newer.profileId, [1, 5])
  const startOn = (profileId: string, at: string) => db.execute(sql`update terms set started_at = ${at}::timestamptz where id in (
    select o.term_id from enrollments e join class_offerings o on o.id = e.offering_id where e.student_profile_id = ${profileId})`)
  await startOn(older.profileId, '2026-01-05T00:00:00Z')
  await startOn(newer.profileId, '2026-09-05T00:00:00Z')
  const { id: filled } = await makePackage({ jurusan: 'FBS', level: 'd3', semester: 2, courseIds: [(await makeCourse('KD32')).id] })
  await db.execute(sql`update curriculum_packages set created_at = '2026-06-01T00:00:00Z' where id = ${filled}`)
  expect(await missingKurikulumSemesters(db, older.profileId)).toEqual([])
  expect(await missingKurikulumSemesters(db, newer.profileId)).toEqual([2])
  expect((await luluskan(older.profileId)).changedIds).toEqual([older.profileId])
  expect((await transkripOf(db, older.profileId)).missing).toBe(0)
  expect(await skipOf(newer.profileId)).toEqual([['KURIKULUM_BELUM_SELESAI', 'Belum mengikuti perkuliahan semester 2 (kurikulum D3 FBS). Ikutkan ia di kelas kuliah semester itu, lalu luluskan.']])
  expect(await brokenRules()).toEqual([])
})

// Emptying a kurikulum semester and filling it again (the board saves each change by itself, so replacing its only mata
// kuliah does this) once dated it as new, and Luluskan stopped asking for it
async function skippedSemester2() {
  await kurikulum('d3', [1, 2, 5])
  await db.execute(sql`update curriculum_packages set created_at = '2020-01-01T00:00:00Z', updated_at = '2020-01-01T00:00:00Z'`)
  const s = await back('24FBS1001', 'd3')
  await classes(s.profileId, [1, 5])
  await db.execute(sql`update terms set started_at = '2026-01-05T00:00:00Z'`)
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([2])
  const cookie = await cookieFor(app)
  const refill = await makeCourse('KD32B')
  const save = async (courseIds: string[]) => {
    const res = await call(app, 'PUT', `/api/curriculum-packages/${await jurusanId('FBS')}/d3/2`, { cookie, json: { courseIds } })
    expect(res.status, await res.clone().text()).toBe(200)
  }
  const importIt = async () => {
    const file = await sheetFile([['Jurusan', 'Program', 'Semester', 'Kode Mata Kuliah'], ['FBS', 'D3', 2, 'KD32B']])
    const res = await upload(app, '/api/curriculum-packages/import', { cookie, file })
    expect([res.status, await res.json()]).toEqual([200, { imported: 1 }])
  }
  return { s, save, refill: { board: () => save([refill.id]), Excel: importIt } }
}

test.each(['board', 'Excel'] as const)('a kurikulum semester emptied and refilled (%s) is still required of a student who skipped it', async (how) => {
  const { s, save, refill } = await skippedSemester2()
  await save([])
  await refill[how]()
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([2])
  expect((await skipOf(s.profileId)).map(([reason]) => reason)).toEqual(['KURIKULUM_BELUM_SELESAI'])
  expect((await transkripOf(db, s.profileId)).missing).toBe(1)
  expect(await brokenRules()).toEqual([])
})

// It was empty when that semester started, so Buat kelas kuliah gave nothing there: SAK-94 again
test.each([['once', 1], ['twice', 2]] as const)('a kurikulum semester that was empty when a semester started is not required after its refill (emptied %s)', async (_, times) => {
  const { s, save, refill } = await skippedSemester2()
  await save([])
  await db.execute(sql`update curriculum_packages set updated_at = '2025-12-01T00:00:00Z' where semester = 2`)
  if (times === 2) await save([])
  await refill.board()
  expect(await missingKurikulumSemesters(db, s.profileId)).toEqual([])
  expect((await transkripOf(db, s.profileId)).missing).toBe(0)
  expect((await luluskan(s.profileId)).changedIds).toEqual([s.profileId])
})
