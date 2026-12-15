import { and, eq, inArray } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { listedOn } from '../src/modules/offerings/meetings.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { heldRow } from '../src/modules/students/classes.ts'
import { cohortMemberships, priorCourseGrades, studentProfiles } from '../src/modules/students/schema.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { checkData } from '../src/db/invariants.ts'
import { call, cookieFor, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm, ownerDb, setStatus, switchOffTerm, tookCourse } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
const gen = (cookie: string, termId: string, cohortId: string) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts: [{ cohortId, semester: 1 }] } })
const slot = { day: 2, startsAt: '08:00', endsAt: '10:00', roomId: null }

async function setup() {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A' })
  const b = await makeCohort({ intakeYear: 2025, label: 'A' })
  const k1 = await makeCourse('MK101', 3)
  const k2 = await makeCourse('MK102', 2)
  await makePackage({ semester: 1, courseIds: [k1.id, k2.id] })
  const sA = await makeStudent({ cohortId: a.id, nim: '26FBS2001' })
  const sB = await makeStudent({ cohortId: b.id, nim: '25FBS2001' })
  const cookie = await cookieFor(app)
  await gen(cookie, term.id, a.id)
  const dosen = await makeDosen({ name: 'Bu Sari' })
  const offeringOf = async (code: string, cohortId = a.id) => {
    const res = await call(app, 'GET', `/api/class-offerings?termId=${term.id}&cohortId=${cohortId}`, { cookie })
    return (await res.json()).items.find((o: { course: { code: string } }) => o.course.code === code).id as string
  }
  const m1 = await offeringOf('MK101')
  const m2 = await offeringOf('MK102')
  await call(app, 'PUT', `/api/class-offerings/${m1}/lecturers`, { cookie, json: { userIds: [dosen.id] } })
  await call(app, 'PUT', `/api/class-offerings/${m1}/slots`, { cookie, json: { slots: [slot] } })
  return { term, a, b, sA, sB, cookie, dosen, m1, m2, offeringOf }
}
const enroll = (cookie: string, offeringId: string, studentProfileId: string) =>
  call(app, 'POST', `/api/class-offerings/${offeringId}/enrollments`, { cookie, json: { studentProfileId } })
const broken = async () => (await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)
const audits = (action: string) => db.select().from(auditLogs).where(eq(auditLogs.action, action))

test('staff can add a retake student from another kelas, once', async () => {
  const { m1, sB, cookie } = await setup()
  const res = await enroll(cookie, m1, sB.profileId)
  expect(res.status).toBe(201)
  expect((await res.json()).students).toContainEqual(expect.objectContaining({ nim: '25FBS2001', cohortName: 'FBS2-25A' }))
  const again = await enroll(cookie, m1, sB.profileId)
  expect(again.status).toBe(409)
  expect((await again.json()).error).toEqual({ code: 'ALREADY_ENROLLED', message: 'Mahasiswa sudah terdaftar di kelas kuliah ini' })
  const [created] = await audits('enrollment.created')
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, sB.profileId)))
  expect(created).toMatchObject({ entityType: 'enrollment', entityId: row.id })
  expect(await audits('enrollment.created')).toHaveLength(1)
})

test('a student cannot hold two offerings of one course in one term', async () => {
  const { term, b, m1, sB, cookie } = await setup()
  await gen(cookie, term.id, b.id)
  const res = await enroll(cookie, m1, sB.profileId)
  expect(res.status).toBe(409)
  expect((await res.json()).error).toEqual({ code: 'COURSE_ALREADY_TAKEN', message: 'Mahasiswa sudah mengambil mata kuliah ini di semester ini' })
})

test('only studying students can be added', async () => {
  const { b, m1, cookie } = await setup()
  const cuti = await makeStudent({ cohortId: b.id, nim: '25FBS2002', status: 'cuti' })
  const res = await enroll(cookie, m1, cuti.profileId)
  expect(res.status).toBe(400)
  expect((await res.json()).error).toEqual({ code: 'STUDENT_NOT_STUDYING', message: 'Statusnya Cuti. Hanya mahasiswa In house yang ikut kelas kuliah; ubah statusnya dulu bila sudah kembali kuliah.' })
  const missing = await enroll(cookie, m1, crypto.randomUUID())
  expect(missing.status).toBe(404)
  expect((await missing.json()).error.code).toBe('STUDENT_NOT_FOUND')
  expect((await enroll(cookie, crypto.randomUUID(), cuti.profileId)).status).toBe(404)
})

test('two adds for one student at once leave a single enrollment', async () => {
  const { m1, sB, cookie } = await setup()
  const res = await Promise.all([1, 2].map(() => enroll(cookie, m1, sB.profileId)))
  expect(res.map((r) => r.status).sort()).toEqual([201, 409])
})

test('removing an enrollment needs the matching offering', async () => {
  const { m1, m2, sA, cookie } = await setup()
  const e = firstRow(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, sA.profileId)).limit(1))
  const wrong = await call(app, 'DELETE', `/api/class-offerings/${e.offeringId === m1 ? m2 : m1}/enrollments/${e.id}`, { cookie })
  expect(wrong.status).toBe(404)
  expect((await wrong.json()).error).toEqual({ code: 'ENROLLMENT_NOT_FOUND', message: 'Data KRS tidak ditemukan' })
  expect((await call(app, 'DELETE', `/api/class-offerings/${e.offeringId}/enrollments/${e.id}`, { cookie })).status).toBe(204)
  expect(await audits('enrollment.deleted')).toEqual([expect.objectContaining({ entityType: 'enrollment', entityId: e.id })])
  // The row stays, marked: a re-run of Buat kelas kuliah then knows staff took the student out
  expect((await db.select().from(enrollments).where(eq(enrollments.id, e.id))).map((r) => r.leftReason)).toEqual(['removed'])
  expect((await call(app, 'DELETE', `/api/class-offerings/${e.offeringId}/enrollments/${e.id}`, { cookie })).status).toBe(404)
})

test('a student sees their own KRS for the active term only', async () => {
  const { term, a, sA, sB, cookie } = await setup()
  const krs = (s: { email: string; password: string }) => loginAs(app, s).then((c) => call(app, 'GET', '/api/me/krs', { cookie: c }))
  const res = await krs(sA)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    term: { id: term.id, name: 'Ganjil 2027/2028' },
    items: [
      { offeringId: expect.any(String), course: { code: 'MK101', name: 'Mata Kuliah MK101', sks: 3 }, cohortName: 'FBS2-26A', lecturers: ['Bu Sari'], slots: [{ ...slot, room: null }] },
      { offeringId: expect.any(String), course: { code: 'MK102', name: 'Mata Kuliah MK102', sks: 2 }, cohortName: 'FBS2-26A', lecturers: [], slots: [] },
    ],
    totalSks: 5,
  })
  expect(await (await krs(sB)).json()).toMatchObject({ items: [], totalSks: 0 })

  // an enrollment in another term does not show
  const past = await makeTerm({ academicYear: 2026, kind: 'genap' })
  await gen(cookie, past.id, a.id)
  expect((await (await krs(sA)).json()).items).toHaveLength(2)

  await db.update(terms).set({ isActive: false })
  expect(await (await krs(sA)).json()).toEqual({ term: null, items: [], totalSks: 0 })
})

test('a lecturer sees only the active term classes they teach', async () => {
  const { dosen, m1 } = await setup()
  const res = await call(app, 'GET', '/api/me/teaching', { cookie: await loginAs(app, dosen) })
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.items).toHaveLength(1)
  expect(body.items[0]).toMatchObject({ id: m1, course: { code: 'MK101' }, slots: [slot], studentCount: 1 })
  const other = await makeDosen()
  expect(await (await call(app, 'GET', '/api/me/teaching', { cookie: await loginAs(app, other) })).json()).toMatchObject({ items: [] })
})

test('the me routes are role-bound', async () => {
  await setup()
  expect((await call(app, 'GET', '/api/me/krs', { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/teaching', { cookie: await cookieFor(app, 'mahasiswa') })).status).toBe(403)
  expect((await call(app, 'GET', '/api/me/krs')).status).toBe(401)
})

test('a class counts only students still In house, and the KRS of one who left is empty', async () => {
  const { term, a, sA, cookie, m1, dosen } = await setup()
  const second = await makeStudent({ cohortId: a.id, nim: '26FBS2002' })
  await gen(cookie, term.id, a.id)
  const count = async () => (await (await call(app, 'GET', `/api/class-offerings/${m1}`, { cookie })).json()).studentCount
  expect(await count()).toBe(2)
  // Off to magang: still on the class list with the new status, no longer counted
  await setStatus(sA.profileId, 'training')
  expect(await count()).toBe(1)
  const detail = await (await call(app, 'GET', `/api/class-offerings/${m1}`, { cookie })).json()
  expect(detail.students.map((s: { nim: string; status: string }) => [s.nim, s.status])).toEqual([['26FBS2001', 'training'], ['26FBS2002', 'in_house']])
  expect((await (await call(app, 'GET', '/api/me/teaching', { cookie: await loginAs(app, dosen) })).json()).items[0].studentCount).toBe(1)
  expect(await (await call(app, 'GET', '/api/me/krs', { cookie: await loginAs(app, sA) })).json()).toMatchObject({ items: [], totalSks: 0 })
  expect((await (await call(app, 'GET', '/api/me/krs', { cookie: await loginAs(app, second) })).json()).items).toHaveLength(2)
})

test('someone in a second program sees only that program in the KRS', async () => {
  const { term, sA, cookie } = await setup()
  // The first record was left, but its class rows are still there
  await setStatus(sA.profileId, 'keluar', 'Pindah')
  const hk = await makeCohort({ jurusan: 'HK', intakeYear: 2025 })
  await makePackage({ jurusan: 'HK', semester: 1, courseIds: [(await makeCourse('HK101', 3)).id, (await makeCourse('HK102', 2)).id] })
  await makeStudent({ cohortId: hk.id, nim: '26FBS2001', userId: sA.userId })
  await gen(cookie, term.id, hk.id)
  const krs = await (await call(app, 'GET', '/api/me/krs', { cookie: await loginAs(app, sA) })).json()
  expect(krs.items.map((i: { cohortName: string }) => i.cohortName)).toEqual(['HK2-25A', 'HK2-25A'])
  expect(krs.totalSks).toBe(5)
})

test('running Buat kelas kuliah again takes in a new member but does not put back a student removed by hand', async () => {
  const { term, a, sA, cookie, m1, m2 } = await setup()
  const gone = firstRow(await db.select().from(enrollments).where(eq(enrollments.offeringId, m1)))
  expect((await call(app, 'DELETE', `/api/class-offerings/${m1}/enrollments/${gone.id}`, { cookie })).status).toBe(204)
  const joined = await makeStudent({ cohortId: a.id, nim: '26FBS2002' })
  const again = await (await gen(cookie, term.id, a.id)).json()
  expect(again.items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 2 })
  const inClass = async (offeringId: string) => (await db.select().from(enrollments).where(and(eq(enrollments.offeringId, offeringId), heldRow))).map((e) => e.studentProfileId).sort()
  expect(await inClass(m1)).toEqual([joined.profileId])
  expect(await inClass(m2)).toEqual([sA.profileId, joined.profileId].sort())
  // A course added to the package later becomes a new class, and everyone In house goes into it
  const pkg = firstRow(await db.select().from(curriculumPackages).where(eq(curriculumPackages.semester, 1)))
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: (await makeCourse('MK103', 2)).id })
  const third = await (await gen(cookie, term.id, a.id)).json()
  expect(third.items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 2 })
  expect(await inClass(m1)).toEqual([joined.profileId])
  // The new member, taken out of a class by hand later, stays out as well
  const mine = firstRow(await db.select().from(enrollments).where(and(eq(enrollments.offeringId, m2), eq(enrollments.studentProfileId, joined.profileId))))
  expect((await call(app, 'DELETE', `/api/class-offerings/${m2}/enrollments/${mine.id}`, { cookie })).status).toBe(204)
  expect((await (await gen(cookie, term.id, a.id)).json()).items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0 })
  expect(await inClass(m2)).toEqual([sA.profileId])
})

// How many classes the student holds, per term and kelas: rows not left (or left only by a status change, still listed)
const heldBy = async (studentProfileId: string) => {
  const rows = await db.select({ termId: classOfferings.termId, cohortId: classOfferings.cohortId }).from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(and(eq(enrollments.studentProfileId, studentProfileId), heldRow))
  return (termId: string, cohortId: string) => rows.filter((r) => r.termId === termId && r.cohortId === cohortId).length
}
const move = (cookie: string, studentProfileId: string, cohortId: string | null) => call(app, 'PATCH', `/api/students/${studentProfileId}`, { cookie, json: { cohortId } })

test('a student who changes kelas leaves the old kelas classes and joins the new ones, in this term and in one made ahead', async () => {
  const { term, a, sA, cookie } = await setup()
  const c = await makeCohort({ intakeYear: 2026, label: 'B' })
  const holder = await makeStudent({ cohortId: c.id, nim: '26FBS2099' })
  // On magang: gives kelas B its program's classes (Cuti members don't, SPI 2026-11-27) and sits in none of them
  await setStatus(holder.profileId, 'training')
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const past = await makeTerm({ academicYear: 2026, kind: 'genap' })
  await gen(cookie, term.id, c.id)
  for (const t of [next, past]) for (const k of [a, c]) await gen(cookie, t.id, k.id)

  expect((await move(cookie, sA.profileId, c.id)).status).toBe(200)
  const n = await heldBy(sA.profileId)
  expect([n(term.id, a.id), n(term.id, c.id)]).toEqual([0, 2])
  expect([n(next.id, a.id), n(next.id, c.id)]).toEqual([0, 2])
  // The term that is over is history
  expect([n(past.id, a.id), n(past.id, c.id)]).toEqual([2, 0])
  const log = firstRow(await audits('student.updated'))
  expect(log.after).toMatchObject({ cohortId: c.id, classesLeft: 4, classesJoined: 4 })
  // Buat kelas kuliah run again has nothing left to do for either kelas
  for (const k of [a, c]) expect((await (await gen(cookie, term.id, k.id)).json()).items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0 })

  // Taken out of every kelas, the student holds no class of this term or the next
  expect((await move(cookie, sA.profileId, null)).status).toBe(200)
  const after = await heldBy(sA.profileId)
  expect([after(term.id, c.id), after(next.id, c.id), after(past.id, a.id)]).toEqual([0, 0, 2])
})

test('a new In house student joins their kelas classes when saved; one saved on Cuti or with no kelas does not', async () => {
  const { term, a, cookie } = await setup()
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  await gen(cookie, next.id, a.id)
  const body = { name: 'Ayu', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd2', jurusanId: await jurusanId('FBS'), phone: '081234567890' }
  const create = async (nim: string, extra: object) => (await call(app, 'POST', '/api/students', { cookie, json: { ...body, nim, ...extra } })).json()
  const s = await create('26FBS2010', { cohortId: a.id })
  const n = await heldBy(s.id)
  // This term and the one made ahead, as a kelas change would
  expect([n(term.id, a.id), n(next.id, a.id)]).toEqual([2, 2])
  expect(defined((await audits('student.created'))[0]).after).toMatchObject({ cohortId: a.id, classesJoined: 4 })
  // Nothing left for Buat kelas kuliah to add
  expect((await (await gen(cookie, term.id, a.id)).json()).items[0]).toMatchObject({ enrollmentsCreated: 0 })

  const cuti = await create('26FBS2011', { cohortId: a.id, status: 'cuti', statusReason: 'Sakit' })
  const none = await create('26FBS2012', {})
  expect((await heldBy(cuti.id))(term.id, a.id)).toBe(0)
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, none.id))).toEqual([])
})

test('a kelas change keeps a class the student already retakes with the new kelas, and puts nobody on Cuti into classes', async () => {
  const { term, a, sA, cookie, m1, offeringOf } = await setup()
  const c = await makeCohort({ intakeYear: 2026, label: 'B' })
  const holder = await makeStudent({ cohortId: c.id, nim: '26FBS2099' })
  // On magang: gives kelas B its program's classes (Cuti members don't, SPI 2026-11-27) and sits in none of them
  await setStatus(holder.profileId, 'training')
  await gen(cookie, term.id, c.id)
  // MK101 by hand with kelas B: out of A's class, into B's
  const own = firstRow(await db.select().from(enrollments).where(and(eq(enrollments.offeringId, m1), eq(enrollments.studentProfileId, sA.profileId))))
  await call(app, 'DELETE', `/api/class-offerings/${m1}/enrollments/${own.id}`, { cookie })
  expect((await enroll(cookie, await offeringOf('MK101', c.id), sA.profileId)).status).toBe(201)
  expect((await move(cookie, sA.profileId, c.id)).status).toBe(200)
  const n = await heldBy(sA.profileId)
  expect([n(term.id, a.id), n(term.id, c.id)]).toEqual([0, 2])
  expect(defined((await audits('student.updated'))[0]).after).toMatchObject({ classesLeft: 1, classesJoined: 1 })

  const cuti = await makeStudent({ cohortId: a.id, nim: '26FBS2005' })
  await gen(cookie, term.id, a.id)
  await setStatus(cuti.profileId, 'cuti', 'Sakit')
  expect((await move(cookie, cuti.profileId, c.id)).status).toBe(200)
  // A's classes, left with the Cuti, stay on their sheets marked (controller ruling 2026-11-29); none of C's yet
  const held = await heldBy(cuti.profileId)
  expect([held(term.id, a.id), held(term.id, c.id)]).toEqual([2, 0])
  // Back In house, A's rows leave with the move and they join the new kelas's classes at once (the owner, 2026-11-20), so a run has nothing to add
  await setStatus(cuti.profileId, 'in_house')
  const back = await heldBy(cuti.profileId)
  expect([back(term.id, a.id), back(term.id, c.id)]).toEqual([0, 2])
  expect((await (await gen(cookie, term.id, c.id)).json()).items[0]).toMatchObject({ offeringsCreated: 0, enrollmentsCreated: 0 })
})

test('with no active semester, a student who holds classes keeps their kelas until one is active', async () => {
  const { term, a, sA, cookie } = await setup()
  const c = await makeCohort({ intakeYear: 2026, label: 'B' })
  const holder = await makeStudent({ cohortId: c.id, nim: '26FBS2099' })
  // On magang: gives kelas B its program's classes (Cuti members don't, SPI 2026-11-27) and sits in none of them
  await setStatus(holder.profileId, 'training')
  await gen(cookie, term.id, c.id)
  const fresh = await makeStudent({ cohortId: a.id, nim: '26FBS2007' })
  await switchOffTerm(term.id)

  const res = await move(cookie, sA.profileId, c.id)
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('NO_ACTIVE_TERM')
  const n = await heldBy(sA.profileId)
  expect([n(term.id, a.id), n(term.id, c.id)]).toEqual([2, 0])
  // Someone with no classes yet can still change kelas, as when kelas are set up before the first semester
  expect((await move(cookie, fresh.profileId, c.id)).status).toBe(200)

  await call(app, 'POST', `/api/terms/${term.id}/activate`, { cookie })
  expect((await move(cookie, sA.profileId, c.id)).status).toBe(200)
  const after = await heldBy(sA.profileId)
  expect([after(term.id, a.id), after(term.id, c.id)]).toEqual([0, 2])
})

// R6 (2026-12-02): a course the student's programs passed in an earlier semester isn't joined again; a retake is a hand add
test('Buat kelas kuliah and a kelas join skip a course the student\'s programs passed in an earlier semester; a failed one is taken again', async () => {
  const { term, a, b, cookie, m1, m2 } = await setup()
  const courseIds = (await db.select({ courseId: classOfferings.courseId }).from(classOfferings).innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .where(inArray(classOfferings.id, [m1, m2])).orderBy(courses.code)).map((r) => r.courseId)
  const k1 = defined(courseIds[0])
  const k2 = defined(courseIds[1])
  const past = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const passed = await makeStudent({ cohortId: b.id, nim: '25FBS2010' })
  const failed = await makeStudent({ cohortId: b.id, nim: '25FBS2011' })
  await tookCourse(passed.profileId, { courseId: k1, termId: past.id, score: 80 })
  await tookCourse(failed.profileId, { courseId: k1, termId: past.id, score: 0 })
  // Passed, then put in it again by a run before the nilai was in: that empty row is no retake
  const rejoined = await makeStudent({ cohortId: b.id, nim: '25FBS2012' })
  await tookCourse(rejoined.profileId, { courseId: k1, termId: past.id, score: 80 })
  await tookCourse(rejoined.profileId, { courseId: k1, termId: (await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })).id, score: null })
  await gen(cookie, term.id, b.id)
  const codes = async (profileId: string) => (await db.select({ code: courses.code }).from(enrollments).innerJoin(courses, eq(courses.id, enrollments.courseId))
    .where(and(eq(enrollments.studentProfileId, profileId), eq(enrollments.termId, term.id), heldRow))).map((r) => r.code).sort()
  expect(await codes(passed.profileId)).toEqual(['MK102'])
  expect(await codes(failed.profileId)).toEqual(['MK101', 'MK102'])
  expect(await codes(rejoined.profileId)).toEqual(['MK102'])

  // A D2 entry whose D1 passed both courses joins kelas A and takes neither; the nightly check doesn't miss its rows
  const d1 = await makeStudent({ jurusan: 'FBS', level: 'd1', nim: '26FBS1001', status: 'lulus', statusSince: '2026-07-01' })
  for (const courseId of [k1, k2]) await tookCourse(d1.profileId, { courseId, termId: past.id, score: 75 })
  const d2 = await makeStudent({ jurusan: 'FBS', level: 'd2', nim: '26FBS1001', userId: d1.userId, statusSince: '2026-08-01' })
  await db.update(studentProfiles).set({ previousProfileId: d1.profileId }).where(eq(studentProfiles.id, d2.profileId))
  expect((await move(cookie, d2.profileId, a.id)).status).toBe(200)
  expect(await codes(d2.profileId)).toEqual([])
  // (The bare Lulus D1 made here has no wisuda record or laporan; only the class rules matter)
  expect(await broken()).not.toContain('an In house kelas member with no row in any of the kelas\'s classes this term')
})

// Decision 2026-12-12: a passed nilai sebelum sistem passes the course, as on the transkrip and for Luluskan, while the
// latest class row has no final; a final of 0 still wins
test('Buat kelas kuliah skips a course a nilai sebelum sistem passed, unless a later final of it is 0', async () => {
  const { term, b, cookie, m1 } = await setup()
  const { courseId: k1 } = firstRow(await db.select({ courseId: classOfferings.courseId }).from(classOfferings).where(eq(classOfferings.id, m1)))
  const past = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  const prior = async (nim: string, row: number | 'partial' | null) => {
    const s = await makeStudent({ cohortId: b.id, nim })
    await db.insert(priorCourseGrades).values({ studentProfileId: s.profileId, courseId: k1, semester: 1, sks: 2, score: '80' })
    if (row === 'partial') {
      const { enrollmentId } = await tookCourse(s.profileId, { courseId: k1, termId: past.id, score: null })
      await db.update(enrollments).set({ scoreKehadiran: '70' }).where(eq(enrollments.id, enrollmentId))
    } else if (row !== null) await tookCourse(s.profileId, { courseId: k1, termId: past.id, score: row })
    return s.profileId
  }
  const alone = await prior('25FBS2013', null)
  const ungraded = await prior('25FBS2014', 'partial')
  const zero = await prior('25FBS2015', 0)
  await gen(cookie, term.id, b.id)
  const codes = async (profileId: string) => (await db.select({ code: courses.code }).from(enrollments).innerJoin(courses, eq(courses.id, enrollments.courseId))
    .where(and(eq(enrollments.studentProfileId, profileId), eq(enrollments.termId, term.id), heldRow))).map((r) => r.code).sort()
  expect([await codes(alone), await codes(ungraded), await codes(zero)]).toEqual([['MK102'], ['MK102'], ['MK101', 'MK102']])
})

test('a hand add is refused for a course in no kurikulum of the student\'s programs, unless they already hold it', async () => {
  const { term, a, sA, cookie, m1 } = await setup()
  const other = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: a.id, courseId: (await makeCourse('MK900')).id, semester: 1 }).returning())
  const refused = await enroll(cookie, other.id, sA.profileId)
  expect([refused.status, (await refused.json()).error]).toEqual([409, { code: 'COURSE_NOT_IN_KURIKULUM', message: 'Mata kuliah ini tidak ada di kurikulum program mahasiswa ini.' }])
  // Another jurusan's student, into an FBS course
  const hk = await makeStudent({ jurusan: 'HK', level: 'd2', nim: '26HK2001', statusSince: '2026-08-01' })
  expect((await (await enroll(cookie, m1, hk.profileId)).json()).error.code).toBe('COURSE_NOT_IN_KURIKULUM')
  // A D1 entry held MK900 (taken before the kurikulum changed): the D2 entry may retake it
  const d1 = await makeStudent({ jurusan: 'FBS', level: 'd1', nim: '26FBS1001', status: 'lulus', statusSince: '2026-07-01' })
  await tookCourse(d1.profileId, { courseId: other.courseId, termId: (await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })).id, score: 0 })
  const d2 = await makeStudent({ jurusan: 'FBS', level: 'd2', nim: '26FBS1001', userId: d1.userId, statusSince: '2027-08-01' })
  await db.update(studentProfiles).set({ previousProfileId: d1.profileId }).where(eq(studentProfiles.id, d2.profileId))
  expect((await enroll(cookie, other.id, d2.profileId)).status).toBe(201)
  // A D1 course passed on to D2 counts as the chain's: the D1 kurikulum has it
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK901')).id] })
  const d1Only = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: a.id, courseId: defined((await db.select().from(courses).where(eq(courses.code, 'MK901')))[0]).id, semester: 1 }).returning())
  expect((await enroll(cookie, d1Only.id, d2.profileId)).status).toBe(201)
})

test('a class added mid-semester lists a student who joined the kelas after the first run from the day they joined', async () => {
  const { term, a, sA, cookie } = await setup()
  const body = { name: 'Ayu', gender: 'p', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd2', jurusanId: await jurusanId('FBS'), phone: '081234567890', cohortId: a.id }
  const late = await (await call(app, 'POST', '/api/students', { cookie, json: { ...body, nim: '26FBS2020' } })).json()
  const joinedAt = new Date('2027-09-01T02:00:00Z')
  await db.update(enrollments).set({ createdAt: joinedAt }).where(eq(enrollments.studentProfileId, late.id))
  const pkg = firstRow(await db.select().from(curriculumPackages).where(eq(curriculumPackages.semester, 1)))
  const added = await makeCourse('MK103', 2)
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: added.id })
  expect((await (await gen(cookie, term.id, a.id)).json()).items[0]).toMatchObject({ offeringsCreated: 1, enrollmentsCreated: 2 })
  const rowOf = async (profileId: string) => firstRow(await db.select().from(enrollments).where(and(eq(enrollments.studentProfileId, profileId), eq(enrollments.courseId, added.id))), 'enrollment')
  expect((await rowOf(sA.profileId)).source).toBe('generated')
  const lateRow = await rowOf(late.id)
  expect([lateRow.source, lateRow.createdAt]).toEqual(['kelas', joinedAt])
})

// Audit 2026-12-09: a late joiner with no kelas rows yet is listed from when their membership began; a member from before the
// first run who has none is listed from the semester start, as the first run's members are
test('a late joiner with no kelas rows is listed from their membership start; an earlier member without rows from the semester start', async () => {
  const { term, a, cookie } = await setup()
  const late = await makeStudent({ cohortId: a.id, nim: '26FBS2021' })
  const early = await makeStudent({ cohortId: a.id, nim: '26FBS2022' })
  const joinedAt = new Date('2099-01-01T02:00:00Z')
  await db.update(cohortMemberships).set({ startedAt: joinedAt }).where(eq(cohortMemberships.studentProfileId, late.profileId))
  await db.update(cohortMemberships).set({ startedAt: new Date('2020-01-01T02:00:00Z') }).where(eq(cohortMemberships.studentProfileId, early.profileId))
  const pkg = firstRow(await db.select().from(curriculumPackages).where(eq(curriculumPackages.semester, 1)))
  const added = await makeCourse('MK103', 2)
  await db.insert(curriculumPackageCourses).values({ packageId: pkg.id, courseId: added.id })
  expect((await gen(cookie, term.id, a.id)).status).toBe(200)
  const rows = async (profileId: string) => (await db.select().from(enrollments).where(eq(enrollments.studentProfileId, profileId))).map((r) => [r.source, r.source === 'kelas' ? r.createdAt : null])
  // Neither had rows, so both take every class of the kelas this term
  expect(await rows(late.profileId)).toEqual(Array(3).fill(['kelas', joinedAt]))
  expect(await rows(early.profileId)).toEqual(Array(3).fill(['generated', null]))
})

// SAK-110: Keluarkan then Tambah mahasiswa on a row Buat kelas kuliah made, in a class made mid-semester, lists the student
// on the same meetings as before: from the semester's start, not from the day the row was made
test('a generated row taken out and added back stays generated, so it lists the student from the semester start again', async () => {
  const { m1, sA, cookie, term } = await setup()
  const row = firstRow(await db.select().from(enrollments).where(and(eq(enrollments.studentProfileId, sA.profileId), eq(enrollments.offeringId, m1))))
  await db.update(enrollments).set({ createdAt: new Date('2027-10-01T02:00:00Z') }).where(eq(enrollments.id, row.id))
  expect((await call(app, 'DELETE', `/api/class-offerings/${m1}/enrollments/${row.id}`, { cookie })).status).toBe(204)
  expect((await enroll(cookie, m1, sA.profileId)).status).toBe(201)
  const back = firstRow(await db.select().from(enrollments).where(eq(enrollments.id, row.id)))
  const t = firstRow(await db.select().from(terms).where(eq(terms.id, term.id)))
  expect([back.source, back.leftAt, listedOn(back, t.startsOn!, t.startsOn)]).toEqual(['generated', null, true])
})
