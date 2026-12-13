// The transkrip rows (spec 2026-12-06-template-spi §2): mata kuliah and nilai sebelum sistem by semester, then magang,
// then a D3's tugas akhir, each with Kredit, Angka, Huruf and K.N, plus the totals and IPK
import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { priorCourseGrades, studentProfiles } from '../src/modules/students/schema.ts'
import { transkripOf } from '../src/modules/students/transkrip.ts'
import { call, cookieFor, makeCourse, makeStudent, makeTerm, tookCourse } from './helpers.ts'
import { makeCandidate, passTugasAkhir } from './graduation-helpers.ts'
import { tugasAkhir } from '../src/modules/magang/schema.ts'

const app = createApp()
const prior = (studentProfileId: string, courseId: string, semester: number, score: string, sks = 2) =>
  db.insert(priorCourseGrades).values({ studentProfileId, courseId, semester, sks, score })

test('rows: kuliah and sebelum sistem by semester, then magang, then tugas akhir', async () => {
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  await passTugasAkhir(s.profileId)
  const mk01 = await makeCourse('MK01', 2)
  await db.update(courses).set({ nameIndonesian: 'Mata Kuliah Satu' }).where(eq(courses.id, mk01.id))
  await prior(s.profileId, mk01.id, 1, '87.95')
  const term = await makeTerm({ academicYear: 2025, kind: 'genap', closed: true })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK02', 3)).id, termId: term.id, score: 79.94, semester: 2 })

  const t = await transkripOf(db, s.profileId)
  expect(t.rows.map((r) => r.source)).toEqual(['sebelum_sistem', 'kuliah', 'magang', 'tugas_akhir'])
  expect(t.rows[0]).toEqual({ no: 1, nameIndonesian: 'Mata Kuliah Satu', name: 'Mata Kuliah MK01', kredit: 2, angka: 88, letter: 'A-', kn: 7.5, source: 'sebelum_sistem' })
  expect(t.rows[1]).toMatchObject({ no: 2, nameIndonesian: null, kredit: 3, angka: 79.9, letter: 'B-', kn: 8.25 })
  expect(t.rows[2]).toMatchObject({ no: 3, name: 'On The Job Training', nameIndonesian: 'Praktek Kerja Lapangan', kredit: 900, angka: 80, letter: 'B', kn: 2700 })
  expect(t.rows[3]).toMatchObject({ no: 4, name: 'Final Paper', nameIndonesian: 'Tugas Akhir', kredit: 4, kn: 12 })
  expect(t).toMatchObject({ totalKredit: 909, totalKn: 2727.75, ipk: 3, missing: 0 })
})

test('a kuliah nilai wins over a prior one for the same course', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  const mk01 = await makeCourse('MK01', 2)
  const mk02 = await makeCourse('MK02', 2)
  // Inserted directly: the import would refuse a course with a kelas kuliah nilai
  await prior(s.profileId, mk01.id, 1, '70')
  await prior(s.profileId, mk02.id, 1, '85')
  const term = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  await tookCourse(s.profileId, { courseId: mk01.id, termId: term.id, score: 92 })
  // A class row with no final yet hides nothing and is no missing nilai: the prior nilai covers the course
  await tookCourse(s.profileId, { courseId: mk02.id, termId: term.id, score: null })

  const t = await transkripOf(db, s.profileId)
  expect(t.rows.filter((r) => r.source !== 'magang').map((r) => [r.name, r.source, r.angka])).toEqual([['Mata Kuliah MK01', 'kuliah', 92], ['Mata Kuliah MK02', 'sebelum_sistem', 85]])
  expect(t.missing).toBe(0)
})

test('the latest entry of the chain wins for a course with prior rows on two entries', async () => {
  const d1 = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2025-08-01', intakeYear: 2024 })
  const d2 = await makeStudent({ nim: '24FBS1001', userId: d1.userId, jurusan: 'FBS', level: 'd2', statusSince: '2025-09-01', intakeYear: 2025 })
  await db.update(studentProfiles).set({ previousProfileId: d1.profileId }).where(eq(studentProfiles.id, d2.profileId))
  const mk01 = await makeCourse('MK01', 2)
  await prior(d1.profileId, mk01.id, 1, '70')
  await prior(d2.profileId, mk01.id, 1, '91')
  const t = await transkripOf(db, d2.profileId)
  expect(t.rows.filter((r) => r.source === 'sebelum_sistem').map((r) => r.angka)).toEqual([91])
  expect((await transkripOf(db, d1.profileId)).rows.filter((r) => r.source === 'sebelum_sistem').map((r) => r.angka)).toEqual([70])
})

test('missing nilai are counted, not totalled', async () => {
  const s = await makeStudent({ nim: '24FBS3001', jurusan: 'FBS', level: 'd3' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  // The tugas akhir is in, with no nilai
  await db.insert(tugasAkhir).values({ studentProfileId: s.profileId, driveId: 'drive-ta', name: 'tugas-akhir.pdf', receivedOn: '2026-11-01', receivedAt: new Date() })
  const term = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK01', 2)).id, termId: term.id, score: 85 })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK02', 2)).id, termId: term.id, score: null })

  const t = await transkripOf(db, s.profileId)
  expect(t.rows.map((r) => r.source)).toEqual(['kuliah', 'magang'])
  expect(t).toMatchObject({ missing: 2, totalKredit: 902, totalKn: 7 + 2700, ipk: 3 })
})

// A 0 is not passed (Lulus needs every nilai above 0): it isn't a B-, it stays out of the rows and the IPK sementara and is
// counted apart (decision by dharmawipraja, 2026-12-11)
test('a nilai of 0 is counted as not passed, not totalled', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  const term = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK01', 2)).id, termId: term.id, score: 90 })
  await tookCourse(s.profileId, { courseId: (await makeCourse('MK02', 2)).id, termId: term.id, score: 0 })

  const t = await transkripOf(db, s.profileId)
  expect(t.rows.map((r) => [r.source, r.angka])).toEqual([['kuliah', 90], ['magang', 80]])
  expect(t).toMatchObject({ failed: 1, missing: 0, totalKredit: 602, totalKn: 7.5 + 1800 })
})

test('no rows: ipk is null', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  // No magang yet: its nilai is missing
  expect(await transkripOf(db, s.profileId)).toEqual({ rows: [], totalKredit: 0, totalKn: 0, ipk: null, missing: 1, failed: 0, notTaken: [] })
})

test('GET /api/students/{id}/transkrip: pimpinan 200, dosen 403', async () => {
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, laporanOn: '2026-10-05' })
  const res = await call(app, 'GET', `/api/students/${s.profileId}/transkrip`, { cookie: await cookieFor(app, 'pimpinan') })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ rows: [{ no: 1, source: 'magang', kredit: 600 }], totalKredit: 600, ipk: 3, missing: 0 })
  expect((await call(app, 'GET', `/api/students/${s.profileId}/transkrip`, { cookie: await cookieFor(app, 'staf_akademik') })).status).toBe(200)
  expect((await call(app, 'GET', `/api/students/${s.profileId}/transkrip`, { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'GET', '/api/students/00000000-0000-4000-8000-000000000000/transkrip', { cookie: await cookieFor(app) })).status).toBe(404)
})
