import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { rooms } from '../src/modules/rooms/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { call, cookieFor, createUser, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, jurusanId, makeStudent, makeTerm, setStatus } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const gen = (cookie: string, termId: string, cohorts: { cohortId: string; semester: number }[]) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts } })
// Semester Berjalan as the Kelas page shows it
const semesterOf = async (cookie: string, cohortId: string) =>
  (await (await call(app, 'GET', '/api/cohorts?pageSize=100', { cookie })).json()).items.find((c: { id: string }) => c.id === cohortId).currentSemester
const cancel = (cookie: string, id: string) => call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })

async function setup() {
  const cohort = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 })
  const k1 = await makeCourse('MK101')
  const k2 = await makeCourse('MK102')
  await makePackage({ semester: 1, courseIds: [k1.id, k2.id] })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const s1 = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  return { cohort, k1, k2, term, s1, cookie: await cookieFor(app) }
}

test('the plan proposes the current semester before a cohort has any classes', async () => {
  const { cohort, term, cookie } = await setup()
  const res = await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })
  expect((await res.json()).items).toEqual([{
    cohort: { id: cohort.id, name: 'FBS2-26A' }, jurusanId: await jurusanId('FBS'), missingCourses: 2, programs: ['d2'], emptyPrograms: [], cutiPrograms: [], activeStudents: 1, trainingStudents: 0,
    currentSemester: 1, proposedSemester: 1, intakeSemester: 3, maxSemester: 4, generated: false, packageCourses: 2, existingClasses: 0,
    bySemester: [
      { semester: 1, emptyPrograms: [], packageCourses: 2 }, { semester: 2, emptyPrograms: ['d2'], packageCourses: 0 },
      { semester: 3, emptyPrograms: [], packageCourses: 0 }, { semester: 4, emptyPrograms: [], packageCourses: 0 },
    ],
  }])
})

// SAK-92: a kelas with no classes yet keeps the semester typed for it, which never moves on by itself. The plan also gives
// the semester its intake reaches in the term (Reguler from the Ganjil of its year, Non-reguler from the Genap), so the page
// can flag the two when they differ; null once the kelas has classes, whose own history counts the semester
test('the plan gives the semester counted from the intake for a kelas with no classes yet', async () => {
  const cookie = await cookieFor(app)
  const genap = await makeTerm({ academicYear: 2026, kind: 'genap', isActive: true })
  const reguler = await makeCohort({ jurusan: 'FBS', level: 'd3', intakeYear: 2024, label: 'A', currentSemester: 2 })
  const nonReguler = await makeCohort({ jurusan: 'FBS', level: 'd3', intakeYear: 2024, intakeWave: 'non_reguler', label: 'A', currentSemester: 5 })
  const later = await makeCohort({ jurusan: 'FBS', level: 'd3', intakeYear: 2027, label: 'A', currentSemester: 1 })
  await makeStudent({ cohortId: reguler.id, nim: '24FBS3001', level: 'd3', intakeYear: 2024 })
  await makeStudent({ cohortId: nonReguler.id, nim: '24FBS3002', level: 'd3', intakeYear: 2024, intakeWave: 'non_reguler' })
  await makeStudent({ cohortId: later.id, nim: '27FBS3001', level: 'd3', intakeYear: 2027 })
  const items = (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${genap.id}`, { cookie })).json()).items
  const row = (id: string) => items.find((r: { cohort: { id: string } }) => r.cohort.id === id)
  expect(row(reguler.id)).toMatchObject({ proposedSemester: 2, intakeSemester: 6 })
  expect(row(nonReguler.id)).toMatchObject({ proposedSemester: 5, intakeSemester: 5 })
  // A term before the intake began has no classes for it, so the kelas is not in its plan (SAK-96)
  expect(row(later.id)).toBeUndefined()
})

test('the plan gives no intake semester once the kelas has classes', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const items = (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${next.id}`, { cookie })).json()).items
  expect(items[0]).toMatchObject({ proposedSemester: 2, intakeSemester: null })
  expect((await (await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })).json()).items[0]).toMatchObject({ generated: true, intakeSemester: null })
})

test('generating creates an offering per package course and enrolls only studying members', async () => {
  const { cohort, term, s1, cookie } = await setup()
  await makeStudent({ cohortId: cohort.id, nim: '26FBS2002', status: 'cuti' })
  const moved = await makeStudent({ cohortId: cohort.id, nim: '26FBS2003' })
  await db.update(cohortMemberships).set({ endedAt: new Date() }).where(eq(cohortMemberships.studentProfileId, moved.profileId))
  const res = await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  expect(await res.json()).toEqual({ items: [{ cohort: { id: cohort.id, name: 'FBS2-26A' }, semester: 1, offeringsCreated: 2, enrollmentsCreated: 2, skipped: null }] })
  const rows = await db.select().from(enrollments)
  expect(rows.map((r) => r.studentProfileId)).toEqual([s1.profileId, s1.profileId])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.generated'))).toHaveLength(1)
})

test('running it again adds only what is missing', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  const pkg = firstRow(await db.select().from(curriculumPackages))
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: (await makeCourse('MK103')).id })
  await makeStudent({ cohortId: cohort.id, nim: '26FBS2004' })
  const res = await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 4, skipped: null })
  expect(await db.select().from(classOfferings)).toHaveLength(3)
  expect(await db.select().from(enrollments)).toHaveLength(6)
})

test('re-running generation does not give a moved student a second offering of the same course', async () => {
  const { cohort, term, s1, cookie } = await setup()
  const b = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'B', currentSemester: 1 })
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }, { cohortId: b.id, semester: 1 }])
  await db.update(cohortMemberships).set({ endedAt: new Date() }).where(eq(cohortMemberships.studentProfileId, s1.profileId))
  await db.insert(cohortMemberships).values({ studentProfileId: s1.profileId, cohortId: b.id })
  const res = await gen(cookie, term.id, [{ cohortId: b.id, semester: 1 }])
  // B had no students, so no classes, until s1 came: its classes are made now, and s1 keeps the ones held with A
  expect((await res.json()).items[0]).toMatchObject({ offeringsCreated: 2, enrollmentsCreated: 0 })
  expect((await db.select().from(enrollments).where(eq(enrollments.studentProfileId, s1.profileId)))).toHaveLength(2)
})

test('after classes in an earlier term the plan proposes the next semester, and generating saves it', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await makePackage({ semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const genap = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const plan = await (await call(app, 'GET', `/api/class-offerings/plan?termId=${genap.id}`, { cookie })).json()
  expect(plan.items[0]).toMatchObject({ currentSemester: 1, proposedSemester: 2, generated: false, packageCourses: 1 })
  await gen(cookie, genap.id, [{ cohortId: cohort.id, semester: 2 }])
  // Made ahead, the next term's classes don't move Semester Berjalan; activating that term does, and the starting
  // semester stored on the kelas stays as it was
  expect(await semesterOf(cookie, cohort.id)).toBe(1)
  await call(app, 'POST', `/api/terms/${term.id}/close`, { cookie })
  expect((await call(app, 'POST', `/api/terms/${genap.id}/activate`, { cookie })).status).toBe(200)
  expect(await semesterOf(cookie, cohort.id)).toBe(2)
  expect(defined((await db.select().from(cohorts).where(eq(cohorts.id, cohort.id)))[0]).currentSemester).toBe(1)
})

test('a term spent on magang is not a semester: the next classes follow the last ones on campus', async () => {
  const { cohort, term, s1, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await makePackage({ semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const genap = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const later = await makeTerm({ academicYear: 2028, kind: 'ganjil' })
  // The whole kelas is away in Genap: listed as on magang, with no classes
  await call(app, 'POST', `/api/terms/${term.id}/close`, { cookie })
  expect((await call(app, 'POST', `/api/terms/${genap.id}/activate`, { cookie })).status).toBe(200)
  await db.update(cohortMemberships).set({ endedAt: new Date() }).where(eq(cohortMemberships.studentProfileId, s1.profileId))
  const away = await makeStudent({ cohortId: cohort.id, nim: '26FBS2008', status: 'training' })
  const plan = async (termId: string) => (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${termId}`, { cookie })).json()).items[0]
  expect(await plan(genap.id)).toMatchObject({ activeStudents: 0, trainingStudents: 1, currentSemester: 1, proposedSemester: 2 })
  // Back on campus a term later: semester 2, not 3
  await db.update(cohortMemberships).set({ endedAt: new Date() }).where(eq(cohortMemberships.studentProfileId, away.profileId))
  await makeStudent({ cohortId: cohort.id, nim: '26FBS2010' })
  expect(await plan(later.id)).toMatchObject({ activeStudents: 1, currentSemester: 1, proposedSemester: 2, packageCourses: 1 })
})

test('a D3 kelas back on campus after its magang semesters is proposed semester 5, and the term right after semester 2 is 3', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd3', intakeYear: 2026, label: 'A' })
  await makePackage({ level: 'd3', semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  await makePackage({ level: 'd3', semester: 5, courseIds: [(await makeCourse('MK501')).id] })
  const genap = await makeTerm({ academicYear: 2027, kind: 'genap', isActive: true })
  const s = await makeStudent({ cohortId: kelas.id, nim: '26FBS3001' })
  expect((await (await gen(cookie, genap.id, [{ cohortId: kelas.id, semester: 2 }])).json()).items[0].offeringsCreated).toBe(1)
  // The term right after semester 2: the students are still In house when it is prepared, before they leave for magang
  const next = await makeTerm({ academicYear: 2028, kind: 'ganjil' })
  expect((await (await call(app, 'GET', `/api/class-offerings/plan?termId=${next.id}`, { cookie })).json()).items[0]).toMatchObject({ activeStudents: 1, currentSemester: 2, proposedSemester: 3 })
  const back = await makeTerm({ academicYear: 2029, kind: 'ganjil' })
  const plan = async () => (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${back.id}`, { cookie })).json()).items[0]
  expect(await plan()).toMatchObject({ activeStudents: 1, currentSemester: 2, proposedSemester: 5, packageCourses: 1, emptyPrograms: [] })
  // Everyone still away: the next semester as before, which Buat kelas kuliah skips as a magang semester
  await setStatus(s.profileId, 'training')
  expect(await plan()).toMatchObject({ activeStudents: 0, trainingStudents: 1, proposedSemester: 3 })
})

test('a cohort without a package, or past its last semester, is skipped and keeps its semester', async () => {
  const { cohort, term, cookie } = await setup()
  const items = (await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 2 }])).json()).items
  expect(items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0, skipped: 'Kurikulum semester 2 masih kosong' })
  expect((await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 5 }])).json()).items[0].skipped).toBe('Semester melebihi jumlah semester program')
  expect(defined((await db.select().from(cohorts).where(eq(cohorts.id, cohort.id)))[0]).currentSemester).toBe(1)
})

test('switching an already generated cohort to another semester in the same term is skipped', async () => {
  const { cohort, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await makePackage({ semester: 2, courseIds: [(await makeCourse('MK201')).id] })
  const items = (await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 2 }])).json()).items
  expect(items[0].skipped).toBe('Kelas kuliah di kelas ini sudah dibuat untuk semester ke-1. Batalkan semua kelas kuliahnya dulu untuk menggantinya ke semester ke-2.')
  expect(await db.select().from(classOfferings)).toHaveLength(2)
  // With every class of that run cancelled, the run is replaced, its rows with it
  for (const o of await db.select().from(classOfferings)) expect((await cancel(cookie, o.id)).status).toBe(200)
  expect((await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 2 }])).json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 1, skipped: null })
  expect((await db.select().from(classOfferings)).map((o) => o.semester)).toEqual([2])
})

test('two staff generating at the same moment get no duplicates and no error', async () => {
  const { cohort, term, cookie } = await setup()
  const res = await Promise.all([1, 2].map(() => gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])))
  expect(res.map((r) => r.status)).toEqual([200, 200])
  expect(await db.select().from(classOfferings)).toHaveLength(2)
  expect(await db.select().from(enrollments)).toHaveLength(2)
})

test('bad requests: unknown term or cohort is a 404, a repeated cohort is a 422, other roles get 403', async () => {
  const { cohort, term, cookie } = await setup()
  expect((await gen(cookie, crypto.randomUUID(), [{ cohortId: cohort.id, semester: 1 }])).status).toBe(404)
  expect((await gen(cookie, term.id, [{ cohortId: crypto.randomUUID(), semester: 1 }])).status).toBe(404)
  expect((await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }, { cohortId: cohort.id, semester: 1 }])).status).toBe(422)
  expect((await gen(cookie, term.id, [])).status).toBe(422)
  const dosen = await cookieFor(app, 'dosen')
  expect((await gen(dosen, term.id, [{ cohortId: cohort.id, semester: 1 }])).status).toBe(403)
  expect((await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie: dosen })).status).toBe(403)
})

test('a semester, kelas or course that classes point at cannot be deleted', async () => {
  const { cohort, k2, term, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await db.delete(curriculumPackageCourses).where(eq(curriculumPackageCourses.courseId, k2.id))
  await db.update(terms).set({ isActive: false }) // the active term is refused for its own reason
  for (const path of [`/api/terms/${term.id}`, `/api/cohorts/${cohort.id}`, `/api/courses/${k2.id}`]) {
    expect((await call(app, 'DELETE', path, { cookie })).status).toBe(409)
  }
  expect((await (await call(app, 'DELETE', `/api/terms/${term.id}`, { cookie })).json()).error.code).toBe('TERM_IN_USE')
})

test('a closed term is history: no run, roster or schedule change there, and it cannot be activated again', async () => {
  const { cohort, term, s1, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  const o = firstRow(await db.select().from(classOfferings))
  const older = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const genap = await makeTerm({ academicYear: 2027, kind: 'genap' })
  await call(app, 'POST', `/api/terms/${term.id}/close`, { cookie })
  expect((await call(app, 'POST', `/api/terms/${genap.id}/activate`, { cookie })).status).toBe(200)
  const closed = (await (await call(app, 'GET', '/api/terms', { cookie })).json()).items.filter((t: { closed: boolean }) => t.closed).map((t: { id: string }) => t.id).sort()
  expect(closed).toEqual([older.id, term.id].sort())
  const code = async (res: Response) => [res.status, (await res.json()).error?.code]
  expect(await code(await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }]))).toEqual([409, 'TERM_CLOSED'])
  expect(await code(await cancel(cookie, o.id))).toEqual([409, 'TERM_CLOSED'])
  expect((await (await cancel(cookie, o.id)).json()).error.message).toMatch(/^Semester .+ sudah lewat, jadi kelas kuliah dan mahasiswanya tidak bisa diubah lagi\.$/)
  expect(await code(await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots: [] } }))).toEqual([409, 'TERM_CLOSED'])
  expect(await code(await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [] } }))).toEqual([409, 'TERM_CLOSED'])
  const row = firstRow(await db.select().from(enrollments))
  expect(await code(await call(app, 'DELETE', `/api/class-offerings/${o.id}/enrollments/${row.id}`, { cookie }))).toEqual([409, 'TERM_CLOSED'])
  expect(await code(await call(app, 'POST', `/api/class-offerings/${o.id}/enrollments`, { cookie, json: { studentProfileId: s1.profileId } }))).toEqual([409, 'TERM_CLOSED'])
  // Mulai of an older one doesn't reopen anything
  expect(await code(await call(app, 'POST', `/api/terms/${term.id}/activate`, { cookie }))).toEqual([409, 'TERM_CLOSED'])
  const fresh = await makeTerm({ academicYear: 2025, kind: 'ganjil' })
  expect(await code(await call(app, 'POST', `/api/terms/${fresh.id}/activate`, { cookie }))).toEqual([409, 'TERM_OLDER'])
  expect(await semesterOf(cookie, cohort.id)).toBe(1)
})

async function generated() {
  const ctx = await setup()
  await gen(ctx.cookie, ctx.term.id, [{ cohortId: ctx.cohort.id, semester: 1 }])
  const rows = await db.select().from(classOfferings)
  const idOf = (courseId: string) => rows.find((r) => r.courseId === courseId)!.id
  return { ...ctx, o1: idOf(ctx.k1.id), o2: idOf(ctx.k2.id) }
}
const put = (cookie: string, id: string, what: 'lecturers' | 'slots', json: unknown) => call(app, 'PUT', `/api/class-offerings/${id}/${what}`, { cookie, json })

test('lecturers and slots are replaced as a whole and show on the list', async () => {
  const { term, o1, cookie } = await generated()
  const sari = await makeDosen({ name: 'Bu Sari' })
  const andi = await makeDosen({ name: 'Pak Andi' })
  expect((await put(cookie, o1, 'lecturers', { userIds: [sari.id, andi.id] })).status).toBe(200)
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Bar' }).returning())
  const slots = [{ day: 3, startsAt: '13:00', endsAt: '15:00', roomId: null }, { day: 1, startsAt: '07:30', endsAt: '09:00', roomId: lab.id }]
  expect((await put(cookie, o1, 'slots', { slots })).status).toBe(200)
  const list = async () => (await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}`, { cookie })).json()).items
  const item = (await list()).find((i: { course: { code: string } }) => i.course.code === 'MK101')
  expect(item).toMatchObject({
    course: { code: 'MK101' }, cohort: { name: 'FBS2-26A' }, semester: 1, studentCount: 1,
    term: { name: 'Ganjil 2027/2028' },
    lecturers: [{ name: 'Bu Sari' }, { name: 'Pak Andi' }],
    slots: [{ day: 1, startsAt: '07:30', endsAt: '09:00', room: 'Lab Bar', roomId: lab.id }, { day: 3, startsAt: '13:00', endsAt: '15:00', room: null, roomId: null }],
  })
  expect((await list()).map((i: { course: { code: string } }) => i.course.code)).toEqual(['MK101', 'MK102'])
  const res = await put(cookie, o1, 'slots', { slots: [] })
  expect((await res.json()).slots).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.schedule_changed'))).toHaveLength(2)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.lecturers_changed'))).toHaveLength(1)
})

test('only active dosen can be assigned', async () => {
  const { o1, cookie } = await generated()
  const staff = await createUser({ roles: ['staf_akademik'] })
  const inactive = await makeDosen({ isActive: false })
  for (const id of [staff.id, inactive.id]) {
    const res = await put(cookie, o1, 'lecturers', { userIds: [id] })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('NOT_A_LECTURER')
  }
  expect((await (await call(app, 'GET', `/api/class-offerings/${o1}`, { cookie })).json()).lecturers).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.lecturers_changed'))).toHaveLength(0)
})

test('bad slot times are a 422', async () => {
  const { o1, cookie } = await generated()
  const good = { day: 1, startsAt: '07:30', endsAt: '09:00', roomId: null }
  for (const bad of [{ startsAt: '09:00', endsAt: '07:30' }, { startsAt: '09:00' }, { startsAt: '24:00' }, { day: 8 }, { day: 0 }, { startsAt: '05:30' }, { endsAt: '22:30' }]) {
    expect((await put(cookie, o1, 'slots', { slots: [{ ...good, ...bad }] })).status).toBe(422)
  }
  // Two rows of one class that overlap on the same day; back to back, or on another day, is fine
  expect((await put(cookie, o1, 'slots', { slots: [good, { ...good, startsAt: '08:00', endsAt: '10:00' }] })).status).toBe(422)
  expect((await put(cookie, o1, 'slots', { slots: [good, { ...good, startsAt: '09:00', endsAt: '10:00' }, { ...good, day: 2 }] })).status).toBe(200)
})

test('a class takes at most 14 jadwal rows and 10 different dosen; an unknown class or semester is a 404', async () => {
  const { o1, cookie } = await generated()
  const at = (i: number) => ({ day: (i % 7) + 1, startsAt: `${String(8 + Math.floor(i / 7)).padStart(2, '0')}:00`, endsAt: `${String(9 + Math.floor(i / 7)).padStart(2, '0')}:00`, roomId: null })
  expect((await put(cookie, o1, 'slots', { slots: Array.from({ length: 14 }, (_, i) => at(i)) })).status).toBe(200)
  expect((await put(cookie, o1, 'slots', { slots: Array.from({ length: 15 }, (_, i) => at(i)) })).status).toBe(422)
  const dosen = await makeDosen()
  expect((await put(cookie, o1, 'lecturers', { userIds: [dosen.id, dosen.id] })).status).toBe(422)
  const many = await Promise.all(Array.from({ length: 11 }, () => makeDosen()))
  expect((await put(cookie, o1, 'lecturers', { userIds: many.map((d) => d.id) })).status).toBe(422)
  const unknown = '00000000-0000-4000-8000-000000000000'
  expect((await put(cookie, unknown, 'slots', { slots: [at(0)] })).status).toBe(404)
  expect((await put(cookie, unknown, 'lecturers', { userIds: [dosen.id] })).status).toBe(404)
  expect((await call(app, 'GET', `/api/class-offerings/plan?termId=${unknown}`, { cookie })).status).toBe(404)
})

test('a lecturer sees only the classes they teach, and never student contact details', async () => {
  const { o1, cookie } = await generated()
  const a = await makeDosen({ name: 'Dosen A' })
  const b = await makeDosen({ name: 'Dosen B' })
  await put(cookie, o1, 'lecturers', { userIds: [a.id] })
  const cookieA = await loginAs(app, a)
  const res = await call(app, 'GET', `/api/class-offerings/${o1}`, { cookie: cookieA })
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.students).toEqual([expect.objectContaining({ nim: '26FBS2001', cohortName: 'FBS2-26A', status: 'in_house' })])
  expect(Object.keys(body.students[0]).sort()).toEqual(['cohortName', 'continuedAs', 'enrollmentId', 'laterStatus', 'left', 'name', 'nim', 'status', 'studentProfileId'])
  const asB = await call(app, 'GET', `/api/class-offerings/${o1}`, { cookie: await loginAs(app, b) })
  expect(asB.status).toBe(404)
  expect((await asB.json()).error.code).toBe('CLASS_OFFERING_NOT_FOUND')
  expect((await call(app, 'GET', `/api/class-offerings/${o1}`, { cookie: await cookieFor(app, 'mahasiswa') })).status).toBe(403)
  await put(cookie, o1, 'lecturers', { userIds: [] })
  expect((await call(app, 'GET', `/api/class-offerings/${o1}`, { cookie: cookieA })).status).toBe(404)
})

test('cancelling a class keeps it, takes it off every list, and a run never makes it again; restoring brings its students back', async () => {
  const { o1, o2, cohort, term, cookie } = await generated()
  const res = await cancel(cookie, o1)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: o1, cancelled: true, studentCount: 0 })
  expect((await db.select().from(enrollments).where(eq(enrollments.offeringId, o1))).map((e) => e.leftReason)).toEqual(['cancelled'])
  const audit = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.cancelled')))
  expect((audit.before as { students: { nim: string }[] }).students.map((s) => s.nim)).toEqual(['26FBS2001'])
  expect((await (await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])).json()).items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0 })
  const addBack = await call(app, 'POST', `/api/class-offerings/${o1}/enrollments`, { cookie, json: { studentProfileId: defined((await db.select().from(enrollments))[0]).studentProfileId } })
  expect(addBack.status).toBe(409)
  expect((await addBack.json()).error).toEqual({ code: 'CLASS_CANCELLED', message: 'Kelas kuliah ini sudah dibatalkan. Pulihkan dulu bila ingin mengubahnya.' })
  const back = await call(app, 'POST', `/api/class-offerings/${o1}/restore`, { cookie })
  expect(await back.json()).toMatchObject({ cancelled: false, studentCount: 1 })
  expect((await db.select().from(enrollments).where(eq(enrollments.offeringId, o2))).map((e) => e.leftReason)).toEqual([null])
})

test('the lecturer picker lists active dosen only, for staf_akademik', async () => {
  const cookie = await cookieFor(app)
  await makeDosen({ name: 'Pak Andi' })
  await makeDosen({ name: 'Bu Rina', isActive: false })
  await createUser({ name: 'Budi', roles: ['pimpinan'] })
  const res = await call(app, 'GET', '/api/lecturers?search=an', { cookie })
  expect((await res.json()).items).toEqual([{ id: expect.any(String), name: 'Pak Andi', email: expect.any(String), supervising: 0, active: true, teaches: false }])
  expect((await call(app, 'GET', '/api/lecturers', { cookie: await cookieFor(app, 'admin_sistem') })).status).toBe(403)
})

// Perbaiki of an ended magang may name a dosen switched off since, so its picker lists them too
test('the lecturer picker with all=1 also lists inactive dosen, marked active: false', async () => {
  const cookie = await cookieFor(app)
  await makeDosen({ name: 'Pak Andi' })
  await makeDosen({ name: 'Bu Rina', isActive: false })
  await createUser({ name: 'Budi', roles: ['pimpinan'] })
  const res = await call(app, 'GET', '/api/lecturers?all=1', { cookie })
  expect(res.status).toBe(200)
  const page = await res.json()
  expect(page.total).toBe(2)
  expect(page.items.map((i: { name: string; active: boolean }) => [i.name, i.active])).toEqual([['Bu Rina', false], ['Pak Andi', true]])
  expect((await call(app, 'GET', '/api/lecturers?all=yes', { cookie })).status).toBe(422)
})

test('the plan counts a cancelled class as made, so the kelas reads complete and a run leaves it cancelled', async () => {
  const { term, cookie, o1 } = await generated()
  const plan = async () => (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })).json()).items[0]
  expect(await plan()).toMatchObject({ generated: true, packageCourses: 2, existingClasses: 2 })
  expect((await cancel(cookie, o1)).status).toBe(200)
  expect(await plan()).toMatchObject({ generated: true, packageCourses: 2, existingClasses: 2 })
})

test('Buat kelas kuliah waits for an active semester, so a run never guesses which semester is over', async () => {
  const { cohort, term, cookie } = await setup()
  await db.update(terms).set({ isActive: false })
  const res = await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'NO_ACTIVE_TERM', message: 'Belum ada semester yang berjalan. Mulai semester dulu, lalu buat kelas kuliahnya.' })
  expect(await db.select().from(classOfferings)).toHaveLength(0)
})

test('lecturers list counts Training students supervised', async () => {
  const cookie = await cookieFor(app)
  const andi = await makeDosen({ name: 'Pak Andi' })
  await makeDosen({ name: 'Bu Rina' })
  const hotel = await makePartner('Hotel A')
  for (const [nim, status] of [['26FBS1001', 'training'], ['26FBS1002', 'training'], ['26FBS1003', 'in_house']] as const) {
    const { profileId } = await makeStudent({ nim, jurusan: 'FBS', level: 'd1', status })
    if (status === 'training') await insertMagang(db, { profileId, supervisorId: andi.id, partnerId: hotel.id, startedOn: null })
  }
  // An ended magang's last pembimbing is not a Training one
  const done = await makeStudent({ nim: '26FBS1004', jurusan: 'FBS', level: 'd1', status: 'in_house' })
  await insertMagang(db, { profileId: done.profileId, supervisorId: andi.id, partnerId: hotel.id, startedOn: null, endedOn: '2026-10-01', endedAs: 'kembali' })
  const items = (await (await call(app, 'GET', '/api/lecturers', { cookie })).json()).items
  expect(items.map((i: { name: string; supervising: number }) => [i.name, i.supervising])).toEqual([['Bu Rina', 0], ['Pak Andi', 2]])
})

test('the plan counts kurikulum courses a generated kelas still lacks, by course', async () => {
  const { cohort, k1, term, cookie } = await setup()
  expect((await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])).status).toBe(200)
  const plan = async () => (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })).json()).items[0]
  expect(await plan()).toMatchObject({ jurusanId: await jurusanId('FBS'), missingCourses: 0 })
  const k3 = await makeCourse('MK103')
  await db.insert(curriculumPackageCourses).values({ packageId: defined((await db.select().from(curriculumPackages))[0]).id, courseId: k3.id })
  expect((await plan()).missingCourses).toBe(1)
  const o1 = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.courseId, k1.id)))
  expect((await cancel(cookie, o1.id)).status).toBe(200)
  expect((await plan()).missingCourses).toBe(1)
  // An extra class of a course outside the kurikulum must not hide the missing one
  const k999 = await makeCourse('MK999')
  await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: k999.id, semester: 1 })
  expect((await plan()).missingCourses).toBe(1)
})

test('Reguler kelas come before Non-reguler ones of the same year, in the plan and on the class list', async () => {
  const { cohort, term, cookie } = await setup()
  const nr = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, intakeWave: 'non_reguler', label: 'A', currentSemester: 1 })
  const b = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'B', currentSemester: 1 })
  await makeStudent({ cohortId: nr.id, nim: '26FBS2101', intakeWave: 'non_reguler' })
  await makeStudent({ cohortId: b.id, nim: '26FBS2102' })
  const plan = await (await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })).json()
  expect(plan.items.map((i: { cohort: { name: string } }) => i.cohort.name)).toEqual(['FBS2-26A', 'FBS2-26B', 'FBS2-26NA'])
  await gen(cookie, term.id, [cohort, b, nr].map((c) => ({ cohortId: c.id, semester: 1 })))
  const list = await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}&pageSize=100`, { cookie })).json()
  expect([...new Set(list.items.map((o: { cohort: { name: string } }) => o.cohort.name))]).toEqual(['FBS2-26A', 'FBS2-26B', 'FBS2-26NA'])
})

test('one Buat kelas kuliah run takes at most 200 kelas', async () => {
  const cookie = await cookieFor(app)
  const term = await makeTerm({ isActive: true })
  const cohorts = Array.from({ length: 201 }, () => ({ cohortId: crypto.randomUUID(), semester: 1 }))
  expect((await gen(cookie, term.id, cohorts)).status).toBe(422)
})

test('a kelas with classes but no studying member left still has its plan row, with nobody to add', async () => {
  const { cohort, term, s1, cookie } = await setup()
  await gen(cookie, term.id, [{ cohortId: cohort.id, semester: 1 }])
  await setStatus(s1.profileId, 'cuti')
  const res = await call(app, 'GET', `/api/class-offerings/plan?termId=${term.id}`, { cookie })
  expect((await res.json()).items).toEqual([expect.objectContaining({
    cohort: { id: cohort.id, name: 'FBS2-26A' }, generated: true, existingClasses: 2, missingCourses: 0, activeStudents: 0, programs: [], cutiPrograms: ['d2'], proposedSemester: 1,
  })])
})

test('dosen and jadwal changes are audited with what was there before and after', async () => {
  const { o1, cookie } = await generated()
  const sari = await makeDosen({ name: 'Bu Sari' })
  const andi = await makeDosen({ name: 'Pak Andi' })
  await put(cookie, o1, 'lecturers', { userIds: [sari.id] })
  await put(cookie, o1, 'lecturers', { userIds: [andi.id, sari.id] })
  const first = { day: 1, startsAt: '07:30', endsAt: '09:00', roomId: null }
  await put(cookie, o1, 'slots', { slots: [first] })
  await put(cookie, o1, 'slots', { slots: [] })
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.entityId, o1)).orderBy(auditLogs.id)
  const of = (action: string) => logs.filter((l) => l.action === action).map((l) => [l.before, l.after])
  expect(of('class_offering.lecturers_changed')).toEqual([
    [{ userIds: [] }, { userIds: [sari.id] }],
    [{ userIds: [sari.id] }, { userIds: [andi.id, sari.id].sort() }],
  ])
  expect(of('class_offering.schedule_changed')).toEqual([
    [{ slots: [] }, { slots: [first] }],
    [{ slots: [expect.objectContaining({ day: 1, startsAt: '07:30', endsAt: '09:00' })] }, { slots: [] }],
  ])
})

test('the class list pages, and a kelas that has classes cannot be deleted even with nobody in it', async () => {
  const { cohort, term, s1, cookie } = await generated()
  const page = async (n: number) => (await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}&pageSize=1&page=${n}`, { cookie })).json())
  expect(await page(1)).toMatchObject({ total: 2, items: [{ course: { code: 'MK101' } }] })
  expect(await page(2)).toMatchObject({ total: 2, items: [{ course: { code: 'MK102' } }] })
  expect((await page(3)).items).toEqual([])
  await db.update(cohortMemberships).set({ endedAt: new Date() }).where(eq(cohortMemberships.studentProfileId, s1.profileId))
  const res = await call(app, 'DELETE', `/api/cohorts/${cohort.id}`, { cookie })
  expect(res.status).toBe(409)
  expect(await db.select().from(classOfferings)).toHaveLength(2)
})

// SAK-96: a kelas whose intake begins after the term has no classes there: Non-reguler 2026 starts in Genap 2026, so the
// Ganjil 2026 plan leaves it out, Buat kelas kuliah skips it and its students miss no class. Reguler 2026 starts now.
test('a kelas whose intake begins after the term is left out of its plan, skipped by Buat kelas kuliah, and misses no class', async () => {
  const cookie = await cookieFor(app)
  const k1 = await makeCourse('MK101')
  await makePackage({ semester: 1, courseIds: [k1.id] })
  const ganjil = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const now = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 })
  const later = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, intakeWave: 'non_reguler', label: 'A', currentSemester: 1 })
  await makeStudent({ cohortId: now.id, nim: '26FBS2001', intakeYear: 2026 })
  const nr = await makeStudent({ cohortId: later.id, nim: '26FBS2002', intakeYear: 2026, intakeWave: 'non_reguler' })
  const plan = async () => (await (await call(app, 'GET', `/api/class-offerings/plan?termId=${ganjil.id}`, { cookie })).json()).items.map((r: { cohort: { id: string } }) => r.cohort.id)
  expect(await plan()).toEqual([now.id])
  const run = await (await gen(cookie, ganjil.id, [{ cohortId: later.id, semester: 1 }])).json()
  expect(run.items).toEqual([expect.objectContaining({ offeringsCreated: 0, skipped: 'Kelas ini baru mulai kuliah di Genap 2026/2027, setelah semester ini, jadi belum mendapat kelas kuliah.' })])
  expect((await (await call(app, 'GET', `/api/students/${nr.profileId}`, { cookie })).json()).missingClasses).toBe(0)
  // In its own first term it is planned as usual
  const genap = await makeTerm({ academicYear: 2026, kind: 'genap' })
  expect((await (await call(app, 'GET', `/api/class-offerings/plan?termId=${genap.id}`, { cookie })).json()).items.map((r: { cohort: { id: string } }) => r.cohort.id)).toContain(later.id)
})
