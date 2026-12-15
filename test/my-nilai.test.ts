import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { and, eq } from 'drizzle-orm'
import { examGrades, latestMagang, tugasAkhir } from '../src/modules/magang/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { enrollments } from '../src/modules/offerings/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { priorCourseGrades } from '../src/modules/students/schema.ts'
import { gradeAll } from './graduation-helpers.ts'
import { call, cookieFor, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePartner, makeStudent, makeTerm, tookCourse } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// Nilai saya (SAK-6): a student's own nilai, as the staff student page's Nilai section shows them; never the component scores

const app = createApp()

type Course = { enrollmentId: string; code: string; final: number | null; counts: boolean; scoredAt: string | null }
type Term = { termId: string; name: string; courses: Course[] }

async function setup() {
  const staf = await cookieFor(app)
  const old = await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true })
  const now = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const [mk101, mk102, mk103, mk104, mk105, p1] = await Promise.all([makeCourse('MK101', 2), makeCourse('MK102', 2), makeCourse('MK103', 2), makeCourse('MK104', 2), makeCourse('MK105', 2), makeCourse('P1', 2)])
  const ayu = await makeStudent({ nim: '25FBS1001', name: 'Ayu', jurusan: 'FBS', level: 'd2' })
  const budi = await makeStudent({ nim: '25FBS1002', name: 'Budi', level: 'd3', jurusan: 'FBS' })
  // Failed MK101 last year, retaking it now with nothing entered yet
  await tookCourse(ayu.profileId, { courseId: mk101.id, termId: old.id, score: 0 })
  await tookCourse(ayu.profileId, { courseId: mk101.id, termId: now.id, score: null })
  await tookCourse(ayu.profileId, { courseId: mk102.id, termId: now.id, score: 80 })
  // Left for Cuti with a nilai: still hers; taken out of a class (removed): not shown
  await tookCourse(ayu.profileId, { courseId: mk104.id, termId: now.id, score: 70, left: 'status' })
  await tookCourse(ayu.profileId, { courseId: mk105.id, termId: now.id, score: 90, left: 'removed' })
  await tookCourse(budi.profileId, { courseId: mk103.id, termId: now.id, score: 60 })
  await db.insert(priorCourseGrades).values({ studentProfileId: ayu.profileId, courseId: p1.id, semester: 1, sks: 2, score: '75' })
  // Ayu's magang graded by all three dosen; Budi's not yet, and his tugas akhir is in without nilai
  for (const s of [ayu, budi]) await insertMagang(db, { profileId: s.profileId, supervisorId: (await makeDosen()).id, partnerId: (await makePartner(`Hotel ${s.profileId.slice(0, 6)}`)).id, startedOn: '2026-01-05', endedOn: '2026-06-30', endedAs: 'kembali' })
  await gradeAll(ayu.profileId, 'ujian_laporan', 80)
  await db.insert(tugasAkhir).values({ studentProfileId: budi.profileId, driveId: 'drive-ta', name: 'ta.pdf', receivedOn: '2026-07-01', receivedAt: new Date() })
  return { staf, old, now, ayu, budi }
}

const courseOf = async (code: string) => firstRow(await db.select({ id: courses.id }).from(courses).where(eq(courses.code, code)), `course ${code}`)

const mine = async (student: { email: string; password: string }) => {
  const res = await call(app, 'GET', '/api/me/nilai-saya', { cookie: await loginAs(app, student) })
  expect(res.status, await res.clone().text()).toBe(200)
  return res.json()
}

test('a student sees their own nilai per semester exactly as the staff student page shows them, and never the component scores (SAK-6)', async () => {
  const { staf, old, now, ayu } = await setup()
  const body = await mine(ayu)
  const staff = await (await call(app, 'GET', `/api/students/${ayu.profileId}/course-nilai`, { cookie: staf })).json()
  expect(body.terms).toEqual(staff.terms)
  const codes = (body.terms as Term[]).map((t) => [t.termId, t.courses.map((c) => [c.code, c.final, c.counts])])
  // The failed attempt is replaced by the retake; MK101 now has nothing yet (belum lengkap), MK104 (left for Cuti) keeps its 70, MK105 (removed) is gone
  expect(codes).toEqual([
    [old.id, [['MK101', 0, false]]],
    [now.id, [['MK101', null, true], ['MK102', 80, true], ['MK104', 70, true]]],
  ])
  // Nothing of a component score reaches the student
  expect(JSON.stringify(body)).not.toMatch(/score(Kehadiran|Tugas|Sikap|Praktik|Ujian)|kehadiran|aspect/i)
  // Imported past grades, as the staff card lists them, without their ids or lock
  expect(body.prior).toEqual([{ id: expect.any(String), level: 'd2', code: 'P1', name: 'Mata Kuliah P1', semester: 1, sks: 2, score: 75, used: true }])
  // The nilai ujian laporan magang: the average once all three dosen are done
  expect(body.exams).toEqual([{ level: 'd2', ujianLaporan: { final: 80, scoredAt: null }, tugasAkhir: null }])
})

test('a student sees only their own nilai; a magang or tugas akhir not graded yet is there without a nilai; staff and dosen can\'t call it (SAK-6)', async () => {
  const { staf, now, budi } = await setup()
  const body = await mine(budi)
  expect((body.terms as Term[]).map((t) => [t.termId, t.courses.map((c) => c.code)])).toEqual([[now.id, ['MK103']]])
  expect(body.prior).toEqual([])
  expect(body.exams).toEqual([{ level: 'd3', ujianLaporan: { final: null, scoredAt: null }, tugasAkhir: { final: null, scoredAt: null } }])
  for (const cookie of [staf, await cookieFor(app, 'dosen'), await cookieFor(app, 'pimpinan')])
    expect((await call(app, 'GET', '/api/me/nilai-saya', { cookie })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/nilai-saya')).status).toBe(401)
})

test('a student with no nilai yet gets empty lists (SAK-6)', async () => {
  const s = await makeStudent({ nim: '26FBS1009', jurusan: 'FBS', level: 'd2' })
  expect(await mine(s)).toEqual({ terms: [], prior: [], exams: [] })
})

test('a magang still running or ended berhenti, and a tugas akhir with only its dosen picked, aren\'t shown as nilai to come (SAK-6)', async () => {
  const running = await makeStudent({ nim: '25FBS1011', jurusan: 'FBS', level: 'd2' })
  await insertMagang(db, { profileId: running.profileId, supervisorId: (await makeDosen()).id, partnerId: (await makePartner('Hotel R')).id, startedOn: '2026-11-01' })
  const stopped = await makeStudent({ nim: '25FBS1012', jurusan: 'FBS', level: 'd3' })
  await insertMagang(db, { profileId: stopped.profileId, supervisorId: (await makeDosen()).id, partnerId: (await makePartner('Hotel S')).id, startedOn: '2026-01-05', endedOn: '2026-02-01', endedAs: 'berhenti' })
  // Staf Akademik picked the tugas akhir's dosen before any document came in
  await db.insert(tugasAkhir).values({ studentProfileId: stopped.profileId })
  expect((await mine(running)).exams).toEqual([])
  expect((await mine(stopped)).exams).toEqual([])
})

test('a past grade imported on both program entries shows twice, each with its program and whether the transkrip prints it (SAK-6)', async () => {
  const staf = await cookieFor(app)
  const kelas = await makeCohort({ level: 'd1', intakeYear: 2025 })
  const d1 = await makeStudent({ nim: '25FBS1021', jurusan: 'FBS', level: 'd1', intakeYear: 2025, cohortId: kelas.id, statusSince: '2025-08-01' })
  const res = await call(app, 'POST', `/api/students/${d1.profileId}/continue`, { cookie: staf, json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2027, angkatan: 27 } })
  expect(res.status, await res.clone().text()).toBe(201)
  const d2 = await res.json()
  const mk = await makeCourse('MK01', 2)
  for (const id of [d1.profileId, d2.id]) await db.insert(priorCourseGrades).values({ studentProfileId: id, courseId: mk.id, semester: 1, sks: 2, score: '75' })
  const prior = (await mine(d1)).prior as { id: string; level: string; used: boolean }[]
  expect(prior.map((p) => [p.level, p.used])).toEqual([['d2', true], ['d1', false]])
  expect(new Set(prior.map((p) => p.id)).size).toBe(2)
})

test('each nilai carries when it was last saved, so the Beranda can show the new ones (SAK-8)', async () => {
  const { ayu, budi } = await setup()
  // MK102's nilai saved on 1 Dec; the magang's three graders on 2, 3 and 4 Dec
  await db.update(enrollments).set({ scoredAt: new Date('2026-12-01T10:00:00+08:00') }).where(and(eq(enrollments.studentProfileId, ayu.profileId), eq(enrollments.courseId, (await courseOf('MK102')).id)))
  const m = firstRow(await db.select({ id: latestMagang.magangId }).from(latestMagang).where(eq(latestMagang.studentProfileId, ayu.profileId)))
  const graders = await db.select({ id: examGrades.id }).from(examGrades).where(eq(examGrades.magangId, m.id!))
  for (const [i, g] of graders.entries()) await db.update(examGrades).set({ scoredAt: new Date(`2026-12-0${i + 2}T10:00:00+08:00`) }).where(eq(examGrades.id, g.id))
  const body = await mine(ayu)
  const scored = (body.terms as Term[]).flatMap((t) => t.courses.map((c) => [c.code, c.scoredAt !== null]))
  expect(scored).toEqual([['MK101', false], ['MK101', false], ['MK102', true], ['MK104', false]])
  // The ujian laporan magang: the latest of its graders' saves
  expect(body.exams[0].ujianLaporan).toEqual({ final: 80, scoredAt: new Date('2026-12-04T10:00:00+08:00').toISOString() })
  expect((await mine(budi)).exams).toEqual([{ level: 'd3', ujianLaporan: { final: null, scoredAt: null }, tugasAkhir: { final: null, scoredAt: null } }])
})
