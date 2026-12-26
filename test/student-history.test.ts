import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classOfferings, enrollments, offeringLecturers, offeringSlots } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, lanjutBody, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()

const history = async (id: string) => call(app, 'GET', `/api/students/${id}/history`, { cookie: await cookieFor(app) })

test('history lists every program, and classes only up to the entry viewed', async () => {
  const t1 = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const t2 = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const kelasD1 = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  const kelasD2 = await makeCohort({ level: 'd2', intakeYear: 2027, label: 'A' })
  const s = await makeStudent({ nim: '25FBS1001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1', gender: 'p', intakeYear: 2025 })
  const res = await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie: await cookieFor(app), json: await lanjutBody({ level: 'd2' }) })
  expect(res.status).toBe(201)
  const d2 = await res.json()
  const o1 = firstRow(await db.insert(classOfferings).values({ termId: t1.id, cohortId: kelasD1.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  const o2 = firstRow(await db.insert(classOfferings).values({ termId: t2.id, cohortId: kelasD2.id, courseId: (await makeCourse('MK201')).id, semester: 1 }).returning())
  await db.insert(enrollments).values([{ studentProfileId: s.profileId, offeringId: o1.id }, { studentProfileId: d2.id, offeringId: o2.id }])
  const dosen = await makeDosen({ name: 'I Ketut Wirata' })
  await db.insert(offeringLecturers).values({ offeringId: o2.id, userId: dosen.id })
  await db.insert(offeringSlots).values({ offeringId: o2.id, day: 2, startsAt: '08:00', endsAt: '12:00', room: 'Main Kitchen' })

  const onD2 = await (await history(d2.id)).json()
  expect(onD2.programs.map((p: { level: string }) => p.level)).toEqual(['d1', 'd2'])
  expect(onD2.classes.map((c: { level: string; course: { code: string } }) => [c.level, c.course.code])).toEqual([['d2', 'MK201'], ['d1', 'MK101']])
  // started: the page hides a term that hasn't started yet and puts the calendar on the newest one that has
  expect(onD2.classes[0].term).toEqual({ academicYear: 2027, kind: 'ganjil', started: false })
  expect(onD2.classes[1].term).toEqual({ academicYear: 2026, kind: 'ganjil', started: true })
  // Dosen and jadwal of the class, as the Kelas Kuliah page shows them
  expect(onD2.classes[0]).toMatchObject({ lecturers: [{ id: dosen.id, name: 'I Ketut Wirata' }], slots: [{ day: 2, startsAt: '08:00', endsAt: '12:00', room: 'Main Kitchen' }] })
  expect(onD2.classes[1]).toMatchObject({ lecturers: [], slots: [] })

  // Viewing D1: both programs still listed, but D2's class is not
  const onD1 = await (await history(s.profileId)).json()
  expect(onD1.programs).toHaveLength(2)
  expect(onD1.classes.map((c: { course: { code: string } }) => c.course.code)).toEqual(['MK101'])
})

test('history lists the newest semester first: a Genap before the Ganjil of its year', async () => {
  const kelas = await makeCohort({ level: 'd2', intakeYear: 2026, label: 'A' })
  const s = await makeStudent({ nim: '26FBS2001', jurusan: 'FBS', level: 'd2', cohortId: kelas.id })
  for (const [academicYear, kind, code] of [[2026, 'ganjil', 'MK101'], [2027, 'ganjil', 'MK301'], [2026, 'genap', 'MK201']] as const) {
    const term = await makeTerm({ academicYear, kind, closed: true })
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse(code)).id, semester: 1 }).returning())
    await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id })
  }
  const { classes } = await (await history(s.profileId)).json()
  expect(classes.map((c: { course: { code: string } }) => c.course.code)).toEqual(['MK301', 'MK201', 'MK101'])
})

test('history gives what each entry\'s asal is read from: the first one\'s program before the system, then the chain order', async () => {
  const cookie = await cookieFor(app)
  const s = await makeStudent({ nim: '25FBS1003', name: 'Citra', jurusan: 'FBS', level: 'd2', gender: 'p', intakeYear: 2025 })
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cameFromLevel: 'd1' } })).status).toBe(200)
  const d3 = await (await call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie, json: await lanjutBody({ level: 'd3' }) })).json()
  const { programs } = await (await history(d3.id)).json()
  expect(programs.map((p: { level: string; status: string; cameFromLevel: string | null }) => [p.level, p.status, p.cameFromLevel])).toEqual([['d2', 'naik_program', 'd1'], ['d3', 'in_house', null]])
  // A first entry with nothing before it is Baru
  const baru = await makeStudent({ nim: '25FBS1004', name: 'Dewi', jurusan: 'FBS', level: 'd1', gender: 'p', intakeYear: 2025 })
  expect((await (await history(baru.profileId)).json()).programs[0].cameFromLevel).toBeNull()
})

test('history of an unknown student is 404', async () => {
  const res = await history('00000000-0000-0000-0000-000000000000')
  expect([res.status, (await res.json()).error.code]).toEqual([404, 'STUDENT_NOT_FOUND'])
})

test('Staf Akademik and Pimpinan read the history', async () => {
  const s = await makeStudent({ nim: '25FBS1002', name: 'Budi', jurusan: 'FBS', level: 'd1', gender: 'l', intakeYear: 2025 })
  expect((await call(app, 'GET', `/api/students/${s.profileId}/history`)).status).toBe(401)
  expect((await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie: await cookieFor(app, 'pimpinan') })).status).toBe(200)
  for (const role of ['dosen', 'admin_sistem', 'mahasiswa'] as const) expect((await call(app, 'GET', `/api/students/${s.profileId}/history`, { cookie: await cookieFor(app, role) })).status).toBe(403)
})
