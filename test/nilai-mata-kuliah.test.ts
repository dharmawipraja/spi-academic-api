import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type ExcelJS from 'exceljs'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { courses } from '../src/modules/courses/schema.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { classOfferings, enrollments, offeringLecturers } from '../src/modules/offerings/schema.ts'
import { studentProfiles } from '../src/modules/students/schema.ts'
import { assertTeaches } from '../src/modules/offerings/service.ts'
import { courseGaps, finalOf } from '../src/modules/offerings/nilai-math.ts'
import { NILAI_GRACE_DAYS } from '../src/modules/offerings/nilai.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, createUser, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makeStudent, makeTerm, ownerDb, readXlsx, setStatus, sheetFile, tookCourse, upload, switchOffTerm, brokenRules } from './helpers.ts'
import { checkData } from '../src/db/invariants.ts'
import { terms } from '../src/modules/terms/schema.ts'
import type { SessionUser } from '../src/types.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()
// The WITA day `days` before today
const witaDaysAgo = (days: number) => new Date(Date.parse(`${witaDate(new Date())}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10)

async function setup() {
  const cohort = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 })
  const course = await makeCourse('MK101')
  await makePackage({ semester: 1, courseIds: [course.id] })
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const student = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const cookie = await cookieFor(app)
  return { cohort, course, term, student, cookie }
}

const generate = (cookie: string, termId: string, cohortId: string) =>
  call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId, cohorts: [{ cohortId, semester: 1 }] } })

test('class keeps the course weights it was made with', async () => {
  const { cohort, course, term, cookie } = await setup()
  await db.update(courses).set({ weightKehadiran: 20, weightTugas: 10, weightSikap: 10, weightPraktik: 35, weightUjian: 25 }).where(eq(courses.id, course.id))
  const res = await generate(cookie, term.id, cohort.id)
  expect(res.status, await res.clone().text()).toBeLessThan(300)
  await db.update(courses).set({ weightKehadiran: 0, weightTugas: 0, weightSikap: 0, weightPraktik: 50, weightUjian: 50 }).where(eq(courses.id, course.id))
  const o = firstRow(await db.select().from(classOfferings))
  expect([o.weightKehadiran, o.weightTugas, o.weightSikap, o.weightPraktik, o.weightUjian]).toEqual([20, 10, 10, 35, 25])
})

test('insert without weights is filled by the trigger', async () => {
  const { cohort, course, term } = await setup()
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1 }).returning())
  expect([o.weightKehadiran, o.weightTugas, o.weightSikap, o.weightPraktik, o.weightUjian]).toEqual([20, 10, 10, 35, 25])
})

type W = [number, number, number, number, number]
type S = (string | null)[]
const cases: [string, W, S, string | null, boolean | null][] = [
  ['all null', [20, 10, 10, 35, 25], [null, null, null, null, null], null, null],
  ['full marks', [20, 10, 10, 35, 25], ['80', '70', '90', '60', '75'], '71.75', true],
  ['a weighted component null', [20, 10, 10, 35, 25], ['80', '70', '90', null, '75'], null, null],
  ['a weight-0 component null', [0, 0, 0, 50, 50], [null, null, null, '60', '70'], '65.00', true],
  ['all zero', [0, 0, 0, 50, 50], [null, null, null, '0', '0'], '0.00', false],
  ['tiny score is a pass', [100, 0, 0, 0, 0], ['0.5', null, null, null, null], '0.50', true],
  ['tie rounds half up', [50, 50, 0, 0, 0], ['33.33', '33.34', null, null, null], '33.34', true],
]

test.each(cases)('final nilai: %s', async (_n, w, s, final, passed) => {
  const { cohort, course, term, student } = await setup()
  const o = firstRow(await db.insert(classOfferings).values({
    termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1,
    weightKehadiran: w[0], weightTugas: w[1], weightSikap: w[2], weightPraktik: w[3], weightUjian: w[4],
  }).returning({ id: classOfferings.id }))
  const e = firstRow(await db.insert(enrollments).values({
    studentProfileId: student.profileId, offeringId: o.id,
    scoreKehadiran: s[0], scoreTugas: s[1], scoreSikap: s[2], scorePraktik: s[3], scoreUjian: s[4],
  }).returning({ id: enrollments.id }))
  expect(await finalOf(e.id)).toEqual({ final, passed })
})

test('assertTeaches: staff pass, a dosen only of their own class', async () => {
  const { cohort, course, term } = await setup()
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1 }).returning({ id: classOfferings.id }))
  const dosen = { id: (await createUser({ email: 'd@x.id', roles: ['dosen'] })).id, roles: ['dosen'] } as unknown as SessionUser
  await expect(assertTeaches(db, o.id, dosen)).rejects.toMatchObject({ code: 'CLASS_OFFERING_NOT_FOUND' })
  await expect(assertTeaches(db, o.id, { id: dosen.id, roles: ['staf_akademik'] } as unknown as SessionUser)).resolves.toBeUndefined()
})

// ---- Nilai sheet ----

const ROUTE = (id: string) => `/api/class-offerings/${id}/nilai`
const MSG_TUTUP = 'Semester ini sudah ditutup. Minta Staf Akademik bila ada nilai yang perlu diperbaiki.'
const MSG_BELUM = 'Semester ini belum dimulai, jadi nilainya belum bisa diisi.'
const MSG_BATAL = 'Kelas kuliah ini dibatalkan. Pulihkan dulu bila ingin mengisi nilainya.'
type Scores = Partial<Record<'kehadiran' | 'tugas' | 'sikap' | 'praktik' | 'ujian', number | null>>
type SheetRow = { enrollmentId: string; studentProfileId: string; nim: string; name: string; left: boolean; scores: Required<Scores>; final: number | null }

async function sheetClass(opts: { isActive?: boolean; closed?: boolean; weights?: W } = {}) {
  const cohort = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 })
  const course = await makeCourse('MK201')
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: opts.isActive ?? true, closed: opts.closed })
  const w = opts.weights
  const o = firstRow(await db.insert(classOfferings).values({
    termId: term.id, cohortId: cohort.id, courseId: course.id, semester: 1,
    ...(w && { weightKehadiran: w[0], weightTugas: w[1], weightSikap: w[2], weightPraktik: w[3], weightUjian: w[4] }),
  }).returning({ id: classOfferings.id }))
  return { cohort, term, o, staf: await cookieFor(app) }
}
const enroll = async (offeringId: string, studentProfileId: string) =>
  defined((await db.insert(enrollments).values({ studentProfileId, offeringId }).returning({ id: enrollments.id }))[0]).id
const readSheet = (cookie: string, id: string) => call(app, 'GET', ROUTE(id), { cookie })
const save = (cookie: string, id: string, rows: { enrollmentId: string; scores: Scores; before?: Scores }[]) => call(app, 'PUT', ROUTE(id), { cookie, json: { rows } })
const refusal = async (res: Response) => { const b = await res.json(); return [res.status, b.error?.code, b.error?.message] }
const teacher = async (offeringId: string) => {
  const d = await makeDosen({ name: 'Pak Dosen' })
  await db.insert(offeringLecturers).values({ offeringId, userId: d.id })
  return { ...d, cookie: await loginAs(app, d) }
}
const FULL = { kehadiran: 80, tugas: 70, sikap: 90, praktik: 60, ujian: 75 }

test('generate does not replace cancelled classes that have nilai', async () => {
  const { cohort, course, term, student, cookie } = await setup()
  expect((await generate(cookie, term.id, cohort.id)).status).toBe(200)
  const o = firstRow(await db.select().from(classOfferings))
  await db.update(enrollments).set({ scoreUjian: '70' }).where(eq(enrollments.studentProfileId, student.profileId))
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  await makePackage({ semester: 2, courseIds: [course.id] })
  const res = await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: cohort.id, semester: 2 }] } })
  expect(res.status).toBe(200)
  expect((await res.json()).items[0].skipped).toBe('Kelas kuliah di kelas ini yang dibatalkan sudah ada nilainya, jadi tidak bisa diganti ke semester ke-2.')
  expect(await db.select().from(classOfferings).where(eq(classOfferings.id, o.id))).toHaveLength(1)
})

test('generate replaces a cancelled run with no nilai, and the audit row names what went (audit 2026-12-09)', async () => {
  const { cohort, course, term, cookie } = await setup()
  expect((await generate(cookie, term.id, cohort.id)).status).toBe(200)
  const o = firstRow(await db.select().from(classOfferings))
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie })).status).toBe(200)
  await makePackage({ semester: 2, courseIds: [course.id] })
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId: cohort.id, semester: 2 }] } })).status).toBe(200)
  expect(await db.select().from(classOfferings).where(eq(classOfferings.id, o.id))).toEqual([])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.generated')).orderBy(desc(auditLogs.createdAt)).limit(1))
  expect(log.after).toMatchObject({ replaced: [{ cohortId: cohort.id, offeringsDeleted: 1, offeringIds: [o.id] }] })
})

test('staff saves and reads a sheet with the final', async () => {
  const { cohort, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001', name: 'Ayu' })
  const e = await enroll(o.id, s.profileId)
  const res = await save(staf, o.id, [{ enrollmentId: e, scores: FULL }])
  expect(res.status, await res.clone().text()).toBe(200)
  const body = await (await readSheet(staf, o.id)).json()
  expect(body).toEqual({
    offeringId: o.id, weights: { kehadiran: 20, tugas: 10, sikap: 10, praktik: 35, ujian: 25 }, editable: true, readOnlyReason: null,
    rows: [{ enrollmentId: e, studentProfileId: s.profileId, nim: '26FBS2001', name: 'Ayu', left: false, continuedAs: null, locked: false, scores: FULL, final: 71.75 }],
  })
  expect(await res.json()).toEqual(body)
})

test('a save whose changed cell someone else saved meanwhile is refused; without before it goes through (audit 2026-12-09)', async () => {
  const { cohort, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001', name: 'Ayu' })
  const e = await enroll(o.id, s.profileId)
  // Both open the sheet empty; staff save tugas 70 first
  expect((await save(staf, o.id, [{ enrollmentId: e, scores: { tugas: 70 }, before: { tugas: null } }])).status).toBe(200)
  const late = await save(staf, o.id, [{ enrollmentId: e, scores: { tugas: 85, ujian: 60 }, before: { tugas: null, ujian: null } }])
  expect([late.status, (await late.json()).error]).toEqual([409, { code: 'NILAI_BERUBAH', message: 'Nilai tugas Ayu baru diubah orang lain (sekarang 70). Periksa nilainya, lalu simpan lagi. Tidak ada yang disimpan.', details: { enrollmentId: e } }])
  expect((await (await readSheet(staf, o.id)).json()).rows[0].scores).toMatchObject({ tugas: 70, ujian: null })
  // A cell set to what is stored is no change, so no conflict; and the Excel import's path sends no before
  expect((await save(staf, o.id, [{ enrollmentId: e, scores: { tugas: 70 }, before: { tugas: null } }])).status).toBe(200)
  expect((await save(staf, o.id, [{ enrollmentId: e, scores: { tugas: 85 } }])).status).toBe(200)
})

test('only sent keys change and null empties one', async () => {
  const { cohort, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  await save(staf, o.id, [{ enrollmentId: e, scores: FULL }])
  const res = await save(staf, o.id, [{ enrollmentId: e, scores: { tugas: null, ujian: 0 } }])
  expect(res.status).toBe(200)
  const row = firstRow((await res.json()).rows as SheetRow[])
  expect(row.scores).toEqual({ ...FULL, tugas: null, ujian: 0 })
  expect(row.final).toBeNull()
  const mid = firstRow(await db.select().from(enrollments).where(eq(enrollments.id, e)))
  expect(mid.scoredById).not.toBeNull()
  expect(mid.scoredAt).not.toBeNull()
  await save(staf, o.id, [{ enrollmentId: e, scores: { kehadiran: null, sikap: null, praktik: null, ujian: null } }])
  const cleared = firstRow(await db.select().from(enrollments).where(eq(enrollments.id, e)))
  expect([cleared.scoredById, cleared.scoredAt]).toEqual([null, null])
})

test('dosen of the class can save, another dosen gets 404', async () => {
  const { cohort, o } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  const d = await teacher(o.id)
  expect((await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }])).status).toBe(200)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.id, e)))
  expect(row.scoredById).toBe(d.id)
  const other = await cookieFor(app, 'dosen')
  expect((await refusal(await readSheet(other, o.id))).slice(0, 2)).toEqual([404, 'CLASS_OFFERING_NOT_FOUND'])
  expect((await refusal(await save(other, o.id, [{ enrollmentId: e, scores: { ujian: 10 } }]))).slice(0, 2)).toEqual([404, 'CLASS_OFFERING_NOT_FOUND'])
})

test('dosen removed from class loses access, scores stay', async () => {
  const { cohort, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  const d = await teacher(o.id)
  expect((await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }])).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie: staf, json: { userIds: [] } })).status).toBe(200)
  expect((await readSheet(d.cookie, o.id)).status).toBe(404)
  expect((await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 10 } }])).status).toBe(404)
  expect((await (await readSheet(staf, o.id)).json()).rows[0].scores.ujian).toBe(80)
})

// The owner, 2026-12-02: the nilai period runs into the next semester, so a dosen keeps writing a closed semester's
// nilai for NILAI_GRACE_DAYS WITA days after Tutup, also once the next one has started; then only Staf Akademik
const closedDaysAgo = (termId: string, days: number, time = '00:00:00') =>
  db.update(terms).set({ closedAt: new Date(`${witaDaysAgo(days)}T${time}+08:00`) }).where(eq(terms.id, termId))
test('a dosen writes nilai for 14 days after Tutup semester, also after the next Mulai; then only staff', async () => {
  const { cohort, term, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  const d = await teacher(o.id)
  expect((await call(app, 'POST', `/api/terms/${term.id}/close`, { cookie: staf })).status).toBe(200)
  expect((await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }])).status).toBe(200)
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  expect((await call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie: staf })).status).toBe(200)
  expect(await (await readSheet(d.cookie, o.id)).json()).toMatchObject({ editable: true, readOnlyReason: null })
  // Closed late on the 14th WITA day before today: still today
  await closedDaysAgo(term.id, NILAI_GRACE_DAYS, '23:59:00')
  expect((await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 81 } }])).status).toBe(200)
  // Closed on the 15th day before: over
  await closedDaysAgo(term.id, NILAI_GRACE_DAYS + 1, '23:59:00')
  expect(await refusal(await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_DITUTUP', MSG_TUTUP])
  expect(await (await readSheet(d.cookie, o.id)).json()).toMatchObject({ editable: false, readOnlyReason: MSG_TUTUP })
  expect(await (await readSheet(staf, o.id)).json()).toMatchObject({ editable: true, readOnlyReason: null })
  expect((await save(staf, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }])).status).toBe(200)
})

test('a semester closed by a later Mulai without ever running gives a dosen no days of nilai', async () => {
  const { cohort, term, o } = await sheetClass({ isActive: false })
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  const d = await teacher(o.id)
  await db.update(terms).set({ closedAt: new Date() }).where(eq(terms.id, term.id))
  expect(await refusal(await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_DITUTUP', MSG_TUTUP])
})

test('not started semester is read-only for staff too', async () => {
  const { cohort, o, staf } = await sheetClass({ isActive: false })
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  expect(await (await readSheet(staf, o.id)).json()).toMatchObject({ editable: false, readOnlyReason: MSG_BELUM })
  expect(await refusal(await save(staf, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_DITUTUP', MSG_BELUM])
})

// A semester switched off after it started (old data or a rollback to v1.2.1) may hold nilai: staff still correct them, a dosen can't
const MSG_NONAKTIF = 'Semester ini sedang tidak berjalan. Minta Staf Akademik bila ada nilai yang perlu diperbaiki.'
test('a semester switched off after it started: staff only, a dosen is refused', async () => {
  const { cohort, term, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  const d = await teacher(o.id)
  await switchOffTerm(term.id)
  expect(await refusal(await save(d.cookie, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_DITUTUP', MSG_NONAKTIF])
  expect(await (await readSheet(d.cookie, o.id)).json()).toMatchObject({ editable: false, readOnlyReason: MSG_NONAKTIF })
  expect(await (await readSheet(staf, o.id)).json()).toMatchObject({ editable: true, readOnlyReason: null })
  expect((await save(staf, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }])).status).toBe(200)
})

test('cancelled class read-only, scores back after Pulihkan', async () => {
  const { cohort, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  await save(staf, o.id, [{ enrollmentId: e, scores: { ujian: 80 } }])
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie: staf })).status).toBe(200)
  expect(await (await readSheet(staf, o.id)).json()).toMatchObject({ editable: false, readOnlyReason: MSG_BATAL, rows: [] })
  expect(await refusal(await save(staf, o.id, [{ enrollmentId: e, scores: { ujian: 90 } }]))).toEqual([409, 'NILAI_DITUTUP', MSG_BATAL])
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie: staf })).status).toBe(200)
  const back = await (await readSheet(staf, o.id)).json()
  expect(back.editable).toBe(true)
  expect(back.rows.map((r: SheetRow) => [r.enrollmentId, r.scores.ujian])).toEqual([[e, 80]])
})

test('left student stays on the sheet and can be graded, removed student is gone', async () => {
  const { cohort, o, staf } = await sheetClass()
  const left = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001', name: 'Ayu' })
  const gone = await makeStudent({ cohortId: cohort.id, nim: '26FBS2002', name: 'Budi' })
  const eLeft = await enroll(o.id, left.profileId)
  const eGone = await enroll(o.id, gone.profileId)
  await db.update(enrollments).set({ leftAt: new Date(), leftReason: 'status' }).where(eq(enrollments.id, eLeft))
  expect((await call(app, 'DELETE', `/api/class-offerings/${o.id}/enrollments/${eGone}`, { cookie: staf })).status).toBe(204)
  const body = await (await readSheet(staf, o.id)).json()
  expect(body.rows.map((r: SheetRow) => [r.name, r.left])).toEqual([['Ayu', true]])
  expect((await save(staf, o.id, [{ enrollmentId: eLeft, scores: { ujian: 70 } }])).status).toBe(200)
  expect((await refusal(await save(staf, o.id, [{ enrollmentId: eGone, scores: { ujian: 70 } }]))).slice(0, 2)).toEqual([400, 'NOT_ON_LIST'])
})

test('weight-0 component refused', async () => {
  const { cohort, o, staf } = await sheetClass({ weights: [0, 0, 0, 50, 50] })
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  expect((await refusal(await save(staf, o.id, [{ enrollmentId: e, scores: { kehadiran: 50 } }]))).slice(0, 2)).toEqual([400, 'KOMPONEN_TIDAK_DINILAI'])
  const res = await save(staf, o.id, [{ enrollmentId: e, scores: { praktik: 60, ujian: 70 } }])
  expect((await res.json()).rows[0].final).toBe(65)
})

// One person, two program entries in one class: D1 (earlier) and D2 (later, previous_profile_id → D1)
async function chain(d1Status: 'naik_program' | 'lulus', d2Status: 'in_house' | 'lulus') {
  const { o, staf } = await sheetClass()
  const d1 = await makeStudent({ nim: '25FBS1001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1', status: d1Status, intakeYear: 2025 })
  const d2 = await makeStudent({ nim: '25FBS1001', userId: d1.userId, jurusan: 'FBS', level: 'd2', status: d2Status, intakeYear: 2026 })
  await db.update(studentProfiles).set({ previousProfileId: d1.profileId }).where(eq(studentProfiles.id, d2.profileId))
  const e1 = await enroll(o.id, d1.profileId)
  const e2 = await enroll(o.id, d2.profileId)
  await db.update(enrollments).set({ scoreUjian: '70' }).where(eq(enrollments.offeringId, o.id))
  return { o, staf, e1, e2 }
}
const MSG_LULUS = 'Ayu Lestari sudah Lulus, jadi nilainya tidak diubah lagi. Urungkan lulus dulu bila nilainya salah.'

test('Lulus locks its own and earlier entries', async () => {
  const { o, staf, e1, e2 } = await chain('naik_program', 'lulus')
  expect(await refusal(await save(staf, o.id, [{ enrollmentId: e1, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_TERKUNCI', MSG_LULUS])
  expect(await refusal(await save(staf, o.id, [{ enrollmentId: e2, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_TERKUNCI', MSG_LULUS])
  expect((await db.select().from(enrollments)).map((r) => r.scoreUjian)).toEqual(['70.00', '70.00'])
})

test('Keluarkan and Batalkan leave a Lulus student\'s counted rows alone (audit 2026-12-08)', async () => {
  const { o, staf, e1, e2 } = await chain('naik_program', 'lulus')
  const MSG = 'Ayu Lestari sudah Lulus dengan nilai kelas kuliah ini, jadi tidak bisa dikeluarkan atau dibatalkan. Urungkan lulus dulu bila perlu.'
  for (const e of [e1, e2]) expect(await refusal(await call(app, 'DELETE', `/api/class-offerings/${o.id}/enrollments/${e}`, { cookie: staf }))).toEqual([409, 'NILAI_TERKUNCI', MSG])
  expect(await refusal(await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie: staf }))).toEqual([409, 'NILAI_TERKUNCI', MSG])
  expect((await db.select().from(enrollments)).map((r) => r.leftReason)).toEqual([null, null])
  expect(defined((await db.select().from(classOfferings).where(eq(classOfferings.id, o.id)))[0]).cancelledAt).toBeNull()
})

test('Keluarkan still takes off the row of a later program that is not Lulus', async () => {
  const { o, staf, e2 } = await chain('lulus', 'in_house')
  expect((await call(app, 'DELETE', `/api/class-offerings/${o.id}/enrollments/${e2}`, { cookie: staf })).status).toBe(204)
})

test('D1 graduate continuing to D2 still gets D2 nilai', async () => {
  const { o, staf, e1, e2 } = await chain('lulus', 'in_house')
  expect((await save(staf, o.id, [{ enrollmentId: e2, scores: { ujian: 80 } }])).status).toBe(200)
  expect(await refusal(await save(staf, o.id, [{ enrollmentId: e1, scores: { ujian: 80 } }]))).toEqual([409, 'NILAI_TERKUNCI', MSG_LULUS])
})

test('the sheet marks the rows a Lulus locks, so the page can leave them out of a save', async () => {
  const { o, staf, e1, e2 } = await chain('lulus', 'in_house')
  const rows = (await (await readSheet(staf, o.id)).json()).rows as { enrollmentId: string; locked: boolean }[]
  expect(Object.fromEntries(rows.map((r) => [r.enrollmentId, r.locked]))).toEqual({ [e1]: true, [e2]: false })
})

test('unchanged value of a Lulus student is a no-op', async () => {
  const { o, staf, e1 } = await chain('lulus', 'in_house')
  const res = await save(staf, o.id, [{ enrollmentId: e1, scores: { ujian: 70 } }])
  expect(res.status).toBe(200)
  const row = firstRow(await db.select().from(enrollments).where(eq(enrollments.id, e1)))
  expect([row.scoreUjian, row.scoredById]).toEqual(['70.00', null])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'enrollment.nilai_saved'))).toHaveLength(0)
})

test('enrollment not on the sheet is NOT_ON_LIST', async () => {
  const { o, staf } = await sheetClass()
  expect(await refusal(await save(staf, o.id, [{ enrollmentId: randomUUID(), scores: { ujian: 70 } }])))
    .toEqual([400, 'NOT_ON_LIST', 'Ada mahasiswa yang tidak terdaftar di kelas kuliah ini. Muat ulang halaman.'])
})

test('audit row has before and after', async () => {
  const { cohort, o, staf } = await sheetClass()
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e = await enroll(o.id, s.profileId)
  await db.update(enrollments).set({ scoreTugas: '50' }).where(eq(enrollments.id, e))
  // tugas sent unchanged: not in the audit
  expect((await save(staf, o.id, [{ enrollmentId: e, scores: { tugas: 50, ujian: 80, sikap: null } }])).status).toBe(200)
  const logs = await db.select().from(auditLogs).where(eq(auditLogs.action, 'enrollment.nilai_saved'))
  expect(logs).toHaveLength(1)
  expect([defined(logs[0]).entityType, defined(logs[0]).entityId]).toEqual(['class_offering', o.id])
  expect(defined(logs[0]).after).toEqual({ rows: [{ enrollmentId: e, before: { ujian: null }, after: { ujian: 80 } }] })
})

// ---- Scores follow a mid-semester move ----

async function twoKelas() {
  const { cohort: a, course, term, cookie } = await setup()
  const b = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'B', currentSemester: 1 })
  await makeStudent({ cohortId: b.id, nim: '26FBS2003' })
  const s = await makeStudent({ cohortId: a.id, nim: '26FBS2002' })
  const profileId = s.profileId
  expect((await generate(cookie, term.id, a.id)).status).toBe(200)
  expect((await generate(cookie, term.id, b.id)).status).toBe(200)
  const rowIn = async (kelas: string) => defined((await db.select({ e: enrollments }).from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .where(and(eq(classOfferings.cohortId, kelas), eq(enrollments.studentProfileId, profileId))))[0]).e
  const moveTo = async (kelas: string) => expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: kelas } })).status).toBe(200)
  const score = (kelas: string, v: number) => rowIn(kelas).then((e) => db.update(enrollments).set({ scoreKehadiran: String(v), scoredAt: new Date() }).where(eq(enrollments.id, e.id)))
  return { a, b, term, cookie, rowIn, moveTo, score, profileId: s.profileId, courseId: course.id }
}

test('move copies scores to the new kelas class', async () => {
  const { a, b, rowIn, moveTo, score } = await twoKelas()
  await score(a.id, 50)
  await moveTo(b.id)
  const [from, to] = [await rowIn(a.id), await rowIn(b.id)]
  expect([from.leftReason, to.leftReason, to.scoreKehadiran]).toEqual(['moved', null, '50.00'])
  expect(to.scoredAt).toEqual(from.scoredAt)
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated')))
  const none = { kehadiran: null, tugas: null, sikap: null, praktik: null, ujian: null }
  expect((log.after as { scoresMoved: unknown }).scoresMoved).toEqual([{ fromEnrollmentId: from.id, toEnrollmentId: to.id, before: none, after: { ...none, kehadiran: 50 } }])
})

// A kelas move while on Cuti: the class left by the status stays on its sheet, marked, with its scores (decided
// 2026-11-29); back In house, it leaves with the move and its scores follow to the new kelas's class
test('kelas change while Cuti keeps the scored status row, and the scores follow on the way back', async () => {
  const { a, b, rowIn, moveTo, score, profileId } = await twoKelas()
  await score(a.id, 50)
  await setStatus(profileId, 'cuti')
  await moveTo(b.id)
  expect([(await rowIn(a.id)).leftReason, (await rowIn(a.id)).scoreKehadiran]).toEqual(['status', '50.00'])
  await setStatus(profileId, 'in_house')
  const [from, to] = [await rowIn(a.id), await rowIn(b.id)]
  expect([from.leftReason, from.scoreKehadiran, to.leftReason, to.scoreKehadiran]).toEqual(['moved', '50.00', null, '50.00'])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

test('move back revives with the scores of the row left', async () => {
  const { a, b, rowIn, moveTo, score } = await twoKelas()
  await score(a.id, 50)
  await moveTo(b.id)
  await score(b.id, 90)
  await moveTo(a.id)
  expect([(await rowIn(a.id)).leftReason, (await rowIn(a.id)).scoreKehadiran]).toEqual([null, '90.00'])
})

test('a kelas move in two saves, through no kelas, carries the scores of the row left last', async () => {
  const { a, b, rowIn, moveTo, score, cookie, profileId, courseId } = await twoKelas()
  // Out of every kelas its nilai have nowhere to go, so staff say yes to that first (SAK-115)
  const noKelas = async () => expect((await call(app, 'PATCH', `/api/students/${profileId}`, { cookie, json: { cohortId: null, leaveNilai: [courseId] } })).status).toBe(200)
  await score(a.id, 50)
  await noKelas()
  await moveTo(b.id)
  expect([(await rowIn(b.id)).leftReason, (await rowIn(b.id)).scoreKehadiran]).toEqual([null, '50.00'])
  // Back to A the same way: A's row, left earlier with 50, comes back with B's newer 90, not its own
  await score(b.id, 90)
  await noKelas()
  await moveTo(a.id)
  expect([(await rowIn(a.id)).leftReason, (await rowIn(a.id)).scoreKehadiran]).toEqual([null, '90.00'])
})

test('move with no scores leaves the target as it is', async () => {
  const { a, b, rowIn, moveTo, score } = await twoKelas()
  await score(a.id, 50)
  await moveTo(b.id)
  await db.update(enrollments).set({ scoreKehadiran: null, scoredAt: null }).where(eq(enrollments.id, (await rowIn(a.id)).id))
  await score(b.id, 70)
  await moveTo(a.id) // left row b has 70: copies
  await db.update(enrollments).set({ scoreKehadiran: null, scoredAt: null }).where(eq(enrollments.id, (await rowIn(a.id)).id))
  await score(b.id, 80)
  await moveTo(b.id) // left row a has none: b keeps 80
  expect((await rowIn(b.id)).scoreKehadiran).toBe('80.00')
})

// ---- Nilai a kelas move would hide (SAK-115) ----

/** Ayu in kelas A with 70 for MK102, added to the kurikulum after the runs, so only A has a class of it; all three have MK101 */
async function onlyInA() {
  const { cohort: a, course: mk101, term, cookie } = await setup()
  const kelas = (label: string) => makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label, currentSemester: 1 })
  const [b, c] = [await kelas('B'), await kelas('C')]
  const ayu = await makeStudent({ cohortId: a.id, nim: '26FBS2002', name: 'Ayu Lestari' })
  for (const [k, nim] of [[b, '26FBS2003'], [c, '26FBS2004']] as const) await makeStudent({ cohortId: k.id, nim })
  for (const k of [a, b, c]) expect((await generate(cookie, term.id, k.id)).status).toBe(200)
  const mk102 = await makeCourse('MK102')
  await ownerDb.execute(sql`insert into curriculum_package_courses (package_id, course_id) select package_id, ${mk102.id} from curriculum_package_courses where course_id = ${mk101.id}`)
  const classOf = async (k: { id: string }) => firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: k.id, courseId: mk102.id, semester: 1 }).returning())
  const inA = await classOf(a)
  const left = firstRow(await db.insert(enrollments).values({ studentProfileId: ayu.profileId, offeringId: inA.id, source: 'generated', scoreTugas: '70', scoredAt: new Date() }).returning())
  const move = (cohortId: string | null, leaveNilai?: string[]) => call(app, 'PATCH', `/api/students/${ayu.profileId}`, { cookie, json: { cohortId, ...(leaveNilai && { leaveNilai }) } })
  const mk102Rows = () => db.select({ cohortId: classOfferings.cohortId, reason: enrollments.leftReason, tugas: enrollments.scoreTugas, id: enrollments.id }).from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .where(and(eq(enrollments.studentProfileId, ayu.profileId), eq(enrollments.courseId, mk102.id)))
  const inKelas = async (k: { id: string }) => (await mk102Rows()).find((r) => r.cohortId === k.id)
  return { a, b, c, term, cookie, ayu, mk101, mk102, left, move, classOf, inKelas }
}
const lastAudit = async (action: string) => firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, action)).orderBy(desc(auditLogs.createdAt)).limit(1)).after as Record<string, unknown>
const cleanData = async () => expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])

test('a kelas move that would hide nilai is refused, naming the student and the mata kuliah, and changes nothing', async () => {
  const { a, b, move, inKelas, mk102, ayu } = await onlyInA()
  const course = firstRow(await db.select().from(courses).where(eq(courses.id, mk102.id)))
  const res = await move(b.id)
  const { error } = await res.json()
  expect([res.status, error.code, error.details]).toEqual([409, 'NILAI_TERTINGGAL', { courses: [{ id: mk102.id, code: 'MK102', name: course.name }] }])
  expect(error.message).toBe(`Nilai Ayu Lestari untuk MK102 ${course.name} tidak ikut ke kelas ${(await kelasLabel(b.id))}, karena di sana ia tidak mendapat kelas kuliahnya semester ini. Nilainya tetap tersimpan, tetapi tidak tampil lagi dan tidak bisa diisi. Sebaiknya pindahkan setelah Tutup semester.`)
  expect(await inKelas(a)).toMatchObject({ reason: null, tugas: '70.00' })
  const [m] = await ownerDb.execute(sql`select cohort_id from cohort_memberships where student_profile_id = ${ayu.profileId} and ended_at is null`)
  expect(m).toEqual({ cohort_id: a.id })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.updated'))).toHaveLength(0)
})
const kelasLabel = async (id: string) => String(defined([...(await ownerDb.execute(sql`select label from cohorts where id = ${id}`))][0]).label)

test('staff who agree to leave that nilai can move the student; agreeing to another mata kuliah is not enough', async () => {
  const { a, b, move, inKelas, mk101, mk102, left } = await onlyInA()
  expect((await refusal(await move(b.id, [mk101.id]))).slice(0, 2)).toEqual([409, 'NILAI_TERTINGGAL'])
  expect((await move(b.id, [mk102.id])).status).toBe(200)
  expect(await inKelas(a)).toMatchObject({ reason: 'moved', tugas: '70.00' })
  expect(await lastAudit('student.updated')).toMatchObject({ cohortId: b.id, scoresLeft: [{ enrollmentId: left.id, course: 'MK102' }] })
  await cleanData()
})

test('taking a student out of their kelas asks too, for every nilai of the semester', async () => {
  const { a, move, mk101, mk102, ayu } = await onlyInA()
  await db.update(enrollments).set({ scoreUjian: '80' }).where(and(eq(enrollments.studentProfileId, ayu.profileId), eq(enrollments.courseId, mk101.id)))
  const { error } = await (await move(null)).json()
  expect([error.code, error.details.courses.map((c: { code: string }) => c.code)]).toEqual(['NILAI_TERTINGGAL', ['MK101', 'MK102']])
  expect(error.message).toContain(`bila ia keluar dari kelas ${await kelasLabel(a.id)}`)
  expect((await move(null, [mk101.id, mk102.id])).status).toBe(200)
})

test('no question without nilai, for a student on Cuti, on the way back, or after Tutup semester', async () => {
  const { a, b, c, move, mk102, left, ayu, inKelas } = await onlyInA()
  // Hidden by an earlier move that staff agreed to: the next moves don't hide it again
  expect((await move(b.id, [mk102.id])).status).toBe(200)
  expect((await move(c.id)).status).toBe(200)
  expect((await move(a.id)).status).toBe(200)
  expect(await inKelas(a)).toMatchObject({ reason: null, tugas: '70.00' })
  await setStatus(ayu.profileId, 'cuti')
  expect((await move(b.id)).status).toBe(200)
  expect(await inKelas(a)).toMatchObject({ reason: 'status', tugas: '70.00' })
  expect((await move(a.id)).status).toBe(200)
  await setStatus(ayu.profileId, 'in_house')
  await db.update(enrollments).set({ scoreTugas: null, scoredAt: null }).where(eq(enrollments.id, left.id))
  expect((await move(b.id)).status).toBe(200)
  expect((await move(a.id)).status).toBe(200)
  await db.update(enrollments).set({ scoreTugas: '70', scoredAt: new Date() }).where(eq(enrollments.id, left.id))
  await ownerDb.execute(sql`update terms set closed_at = now() where is_active`)
  expect((await move(b.id)).status).toBe(200)
  expect(await inKelas(a)).toMatchObject({ reason: null, tugas: '70.00' })
})

test('Buat kelas kuliah gives a class made later the nilai left in the old kelas, once, and says so in its audit row', async () => {
  const { b, term, cookie, move, inKelas, mk102, left } = await onlyInA()
  expect((await move(b.id, [mk102.id])).status).toBe(200)
  expect((await generate(cookie, term.id, b.id)).status).toBe(200)
  const made = defined(await inKelas(b))
  expect(made).toMatchObject({ reason: null, tugas: '70.00' })
  const none = { kehadiran: null, tugas: null, sikap: null, praktik: null, ujian: null }
  expect((await lastAudit('class_offering.generated')).scoresMoved).toEqual([{ fromEnrollmentId: left.id, toEnrollmentId: made.id, before: none, after: { ...none, tugas: 70 } }])
  // A second run leaves what the dosen changed since
  await db.update(enrollments).set({ scoreTugas: '90' }).where(eq(enrollments.id, made.id))
  expect((await generate(cookie, term.id, b.id)).status).toBe(200)
  expect(await inKelas(b)).toMatchObject({ tugas: '90.00' })
  expect(await lastAudit('class_offering.generated')).not.toHaveProperty('scoresMoved')
  await cleanData()
})

test('a kelas in another kurikulum semester: the move asks, and a class made there later takes the nilai', async () => {
  const { cohort: a, course, term, cookie, student } = await setup()
  const other = await makeCourse('MK201')
  await makePackage({ semester: 2, courseIds: [other.id] })
  const b = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'B', currentSemester: 2 })
  await makeStudent({ cohortId: b.id, nim: '26FBS2003' })
  const run = (cohortId: string, semester: number) => call(app, 'POST', '/api/class-offerings/generate', { cookie, json: { termId: term.id, cohorts: [{ cohortId, semester }] } })
  expect([(await run(a.id, 1)).status, (await run(b.id, 2)).status]).toEqual([200, 200])
  await db.update(enrollments).set({ scoreUjian: '88' }).where(eq(enrollments.studentProfileId, student.profileId))
  const move = (leaveNilai?: string[]) => call(app, 'PATCH', `/api/students/${student.profileId}`, { cookie, json: { cohortId: b.id, ...(leaveNilai && { leaveNilai }) } })
  expect((await refusal(await move())).slice(0, 2)).toEqual([409, 'NILAI_TERTINGGAL'])
  expect((await move([course.id])).status).toBe(200)
  await ownerDb.execute(sql`insert into curriculum_package_courses (package_id, course_id) select package_id, ${course.id} from curriculum_package_courses where course_id = ${other.id}`)
  expect((await run(b.id, 2)).status).toBe(200)
  const [row] = await db.select({ ujian: enrollments.scoreUjian }).from(enrollments).innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId))
    .where(and(eq(enrollments.studentProfileId, student.profileId), eq(enrollments.courseId, course.id), eq(classOfferings.cohortId, b.id)))
  expect(row).toEqual({ ujian: '88.00' })
  await cleanData()
})

test('nilai left in A follows to C when only A and C have the mata kuliah, and not an old one over a row emptied since', async () => {
  const { a, b, c, move, classOf, inKelas, mk102 } = await onlyInA()
  await classOf(c)
  expect((await move(b.id, [mk102.id])).status).toBe(200)
  expect((await move(c.id)).status).toBe(200)
  expect(await inKelas(c)).toMatchObject({ reason: null, tugas: '70.00' })
  // C's nilai is emptied: A's old 70, still on its marked row, must not come back with the move to a kelas that has the course
  await db.update(enrollments).set({ scoreTugas: null, scoredAt: null }).where(eq(enrollments.id, defined(await inKelas(c)).id))
  await classOf(b)
  expect((await move(b.id)).status).toBe(200)
  expect(await inKelas(b)).toMatchObject({ reason: null, tugas: null })
  expect(await inKelas(a)).toMatchObject({ reason: 'moved', tugas: '70.00' })
})

test('nilai emptied in the kelas left last stays empty, however the student reaches the next class', async () => {
  const { a, b, c, term, cookie, move, classOf, inKelas } = await onlyInA()
  await classOf(c)
  // A's 70 goes along to C and is emptied there; B has no class of the course
  expect((await move(c.id)).status).toBe(200)
  await db.update(enrollments).set({ scoreTugas: null, scoredAt: null }).where(eq(enrollments.id, defined(await inKelas(c)).id))
  expect((await move(b.id)).status).toBe(200)
  // Through Buat kelas kuliah for B, then through a move to a D that has the course
  expect((await generate(cookie, term.id, b.id)).status).toBe(200)
  expect(await inKelas(b)).toMatchObject({ reason: null, tugas: null })
  await db.delete(enrollments).where(eq(enrollments.id, defined(await inKelas(b)).id))
  const d = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'D', currentSemester: 1 })
  await classOf(d)
  expect((await move(d.id)).status).toBe(200)
  expect(await inKelas(d)).toMatchObject({ reason: null, tugas: null })
  expect(await inKelas(a)).toMatchObject({ reason: 'moved', tugas: '70.00' })
})

test('no copy into a closed term', async () => {
  const { a, b, rowIn, moveTo, score, profileId } = await twoKelas()
  await score(a.id, 50)
  await ownerDb.execute(sql`update terms set closed_at = now() where is_active`)
  await moveTo(b.id)
  expect((await rowIn(a.id)).leftReason).toBeNull()
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, profileId))).toHaveLength(1)
})

const takeOut = async (cookie: string, e: { id: string; offeringId: string }) =>
  expect((await call(app, 'DELETE', `/api/class-offerings/${e.offeringId}/enrollments/${e.id}`, { cookie })).status).toBe(204)
const addByHand = async (cookie: string, offeringId: string, studentProfileId: string) =>
  expect((await call(app, 'POST', `/api/class-offerings/${offeringId}/enrollments`, { cookie, json: { studentProfileId } })).status).toBe(201)

// Put back by hand into a class of their own kelas: a kelas row, not a retake, so it leaves with a later kelas move
test('own kelas class put back by hand, then Cuti and a kelas move: back In house it leaves with the move, scores follow', async () => {
  const { a, b, cookie, rowIn, moveTo, score, profileId } = await twoKelas()
  await takeOut(cookie, await rowIn(a.id))
  await addByHand(cookie, (await rowIn(a.id)).offeringId, profileId)
  await score(a.id, 50)
  await setStatus(profileId, 'cuti')
  await moveTo(b.id)
  await setStatus(profileId, 'in_house')
  const [from, to] = [await rowIn(a.id), await rowIn(b.id)]
  expect([from.leftReason, to.leftReason, to.scoreKehadiran]).toEqual(['moved', null, '50.00'])
  expect(await brokenRules()).toEqual([])
})

test('a retake by hand in another kelas\'s class comes back after Cuti', async () => {
  const { a, b, cookie, rowIn, profileId } = await twoKelas()
  const own = await rowIn(a.id)
  await takeOut(cookie, own)
  const other = firstRow(await db.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, b.id)))
  await addByHand(cookie, other.id, profileId)
  await setStatus(profileId, 'cuti')
  await setStatus(profileId, 'in_house')
  expect([(await rowIn(b.id)).leftReason, (await rowIn(b.id)).source, (await rowIn(a.id)).leftReason]).toEqual([null, 'manual', 'removed'])
  expect(await brokenRules()).toEqual([])
})

// To a kelas with no class of the course this term, so nothing else holds it and Pulihkan brings the row back
test('Pulihkan after a kelas move takes an own-kelas row put back by hand off the list', async () => {
  const { a, cookie, rowIn, moveTo, profileId } = await twoKelas()
  const c = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'C', currentSemester: 1 })
  const own = await rowIn(a.id)
  await takeOut(cookie, own)
  await addByHand(cookie, own.offeringId, profileId)
  expect((await call(app, 'POST', `/api/class-offerings/${own.offeringId}/cancel`, { cookie })).status).toBe(200)
  await moveTo(c.id)
  expect((await call(app, 'POST', `/api/class-offerings/${own.offeringId}/restore`, { cookie })).status).toBe(200)
  expect((await rowIn(a.id)).leftReason).toBe('moved')
  expect(await brokenRules()).toEqual([])
})

// Pulihkan reads the order: a kelas move made while In house took the row off, so Cuti after it doesn't put it back on
test('Pulihkan: moved kelas while In house, then Cuti, the row stays off the list', async () => {
  const { a, cookie, rowIn, moveTo, profileId } = await twoKelas()
  const c = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'C', currentSemester: 1 })
  const own = await rowIn(a.id)
  expect((await call(app, 'POST', `/api/class-offerings/${own.offeringId}/cancel`, { cookie })).status).toBe(200)
  await moveTo(c.id)
  await setStatus(profileId, 'cuti')
  expect((await call(app, 'POST', `/api/class-offerings/${own.offeringId}/restore`, { cookie })).status).toBe(200)
  expect((await rowIn(a.id)).leftReason).toBe('moved')
  expect(await brokenRules()).toEqual([])
})

test('Pulihkan: Cuti, then a kelas move, the row is back on the list, marked', async () => {
  const { a, cookie, rowIn, moveTo, profileId } = await twoKelas()
  const c = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'C', currentSemester: 1 })
  const own = await rowIn(a.id)
  expect((await call(app, 'POST', `/api/class-offerings/${own.offeringId}/cancel`, { cookie })).status).toBe(200)
  await setStatus(profileId, 'cuti')
  await moveTo(c.id)
  expect((await call(app, 'POST', `/api/class-offerings/${own.offeringId}/restore`, { cookie })).status).toBe(200)
  expect((await rowIn(a.id)).leftReason).toBe('status')
  expect(await brokenRules()).toEqual([])
})

test('the source migration makes a hand add into the own kelas a kelas row and keeps a retake manual', async () => {
  const fix = readFileSync('drizzle/0017_enrollment_source_kelas.sql', 'utf8')
  const { a, b, cookie, rowIn, profileId } = await twoKelas()
  const own = await rowIn(a.id)
  await takeOut(cookie, own)
  await addByHand(cookie, own.offeringId, profileId)
  await takeOut(cookie, own)
  const other = firstRow(await db.select({ id: classOfferings.id }).from(classOfferings).where(eq(classOfferings.cohortId, b.id)))
  await addByHand(cookie, other.id, profileId)
  // As the release before stamped every hand add
  await db.update(enrollments).set({ source: 'manual' }).where(eq(enrollments.studentProfileId, profileId))
  await ownerDb.execute(sql.raw(fix))
  expect([(await rowIn(a.id)).source, (await rowIn(b.id)).source]).toEqual(['kelas', 'manual'])
})

// ---- Nilai Excel template and import ----

const TEMPLATE = (id: string) => `${ROUTE(id)}/template`
const IMPORT = (id: string, dry = false) => `${ROUTE(id)}/import${dry ? '?dryRun=1' : ''}`
const HEAD7 = ['NIM', 'Nama', 'Kehadiran (20%)', 'Tugas (10%)', 'Sikap (10%)', 'UAS (25%)', 'Praktik (35%)']
const importSheet = (cookie: string, id: string, rows: ExcelJS.CellValue[][], dry = false) =>
  sheetFile([HEAD7, ...rows]).then((file) => upload(app, IMPORT(id, dry), { cookie, file }))
const scoresOf = async (id: string) => firstRow(await db.select().from(enrollments).where(eq(enrollments.id, id)))
const audits = async () => (await db.select().from(auditLogs).where(eq(auditLogs.action, 'enrollment.nilai_saved'))).length

async function twoStudents() {
  const c = await sheetClass()
  const a = await makeStudent({ cohortId: c.cohort.id, nim: '26FBS2001', name: 'Ayu' })
  const b = await makeStudent({ cohortId: c.cohort.id, nim: '26FBS2002', name: 'Budi' })
  return { ...c, a, b, ea: await enroll(c.o.id, a.profileId), eb: await enroll(c.o.id, b.profileId) }
}

test('template has the weighted columns and current scores', async () => {
  const { o, staf, ea } = await twoStudents()
  await db.update(enrollments).set({ scoreUjian: '75' }).where(eq(enrollments.id, ea))
  const res = await call(app, 'GET', TEMPLATE(o.id), { cookie: staf })
  expect(res.headers.get('content-disposition')).toBe('attachment; filename="nilai-MK201-FBS2-26A.xlsx"')
  expect(await readXlsx(res)).toEqual([HEAD7, ['26FBS2001', 'Ayu', '', '', '', '75', ''], ['26FBS2002', 'Budi', '', '', '', '', '']])
  // Audited as the class export is (audit 2026-12-09)
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.nilai_template_downloaded')))
  expect([log.entityId, log.after]).toEqual([o.id, { count: 2 }])
})

test('template shows only weighted components', async () => {
  const z = await sheetClass({ weights: [0, 0, 0, 50, 50] })
  expect((await readXlsx(await call(app, 'GET', TEMPLATE(z.o.id), { cookie: z.staf })))[0]).toEqual(['NIM', 'Nama', 'UAS (50%)', 'Praktik (50%)'])
})

test('import saves all rows', async () => {
  const { o, staf, ea, eb } = await twoStudents()
  const res = await importSheet(staf, o.id, [['26fbs2001', 'ignored', 80, 70, 90, 75, 60], ['26FBS2002', '', null, null, null, 50, null]])
  expect([res.status, await res.json()]).toEqual([200, { imported: 2 }])
  expect((await scoresOf(ea)).scoreUjian).toBe('75.00')
  expect([(await scoresOf(eb)).scoreUjian, (await scoresOf(eb)).scoreTugas]).toEqual(['50.00', null])
  expect(await audits()).toBe(1)
})

test('re-uploading the template untouched with a Lulus classmate goes through', async () => {
  const { o, staf, cohort } = await sheetClass()
  const lulus = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001', name: 'Ayu', status: 'lulus' })
  const other = await makeStudent({ cohortId: cohort.id, nim: '26FBS2002', name: 'Budi' })
  const e1 = await enroll(o.id, lulus.profileId)
  const e2 = await enroll(o.id, other.profileId)
  await db.update(enrollments).set({ scoreUjian: '70' }).where(inArray(enrollments.id, [e1, e2]))
  const file = new File([await (await call(app, 'GET', TEMPLATE(o.id), { cookie: staf })).arrayBuffer()], 'nilai.xlsx')
  const res = await upload(app, IMPORT(o.id), { cookie: staf, file })
  expect([res.status, await res.json(), await audits()]).toEqual([200, { imported: 0 }, 0])
})

// SAK-47: the template names its kelas kuliah, so a file for MK201 can't overwrite MK202's nilai
test('a template from another kelas kuliah is refused and changes nothing', async () => {
  const { o, staf, cohort, term, a, b, ea } = await twoStudents()
  const other = await makeCourse('MK202')
  const o2 = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: other.id, semester: 1 }).returning({ id: classOfferings.id }))
  const e2 = await enroll(o2.id, a.profileId)
  await enroll(o2.id, b.profileId)
  await db.update(enrollments).set({ scoreUjian: '70' }).where(eq(enrollments.id, ea))
  const file = new File([await (await call(app, 'GET', TEMPLATE(o.id), { cookie: staf })).arrayBuffer()], 'nilai.xlsx')
  for (const dry of [true, false]) {
    const res = await upload(app, IMPORT(o2.id, dry), { cookie: staf, file })
    expect(await refusal(res)).toEqual([422, 'WRONG_KELAS_KULIAH', 'File ini untuk MK201 FBS2-26A, bukan kelas kuliah ini. Unduh template dari kelas kuliah ini.'])
  }
  expect([(await scoresOf(e2)).scoreUjian, await audits()]).toEqual([null, 0])
  // Its own kelas kuliah still takes it
  expect((await upload(app, IMPORT(o.id), { cookie: staf, file })).status).toBe(200)
})

// SAK-93: the template keeps the nilai it was made with, so an old file can't put back a nilai changed since. A cell still
// holding its downloaded value is left alone; one the dosen changed over a nilai changed since is refused, naming the row
async function editTemplate(cookie: string, id: string, edit: (ws: ExcelJS.Worksheet) => void): Promise<File> {
  const { default: Excel } = await import('exceljs')
  const wb = new Excel.Workbook()
  await wb.xlsx.load(await (await call(app, 'GET', TEMPLATE(id), { cookie })).arrayBuffer() as ExcelJS.Buffer)
  edit(wb.getWorksheet('Data')!)
  return new File([await wb.xlsx.writeBuffer() as ArrayBuffer], 'nilai.xlsx')
}

test('an old template leaves a nilai changed since its download as it is', async () => {
  const { o, staf, ea, eb } = await twoStudents()
  await save(staf, o.id, [{ enrollmentId: ea, scores: { tugas: 70 } }])
  // UAS filled for Ayu (row 2) in the file; Tugas still 70 as downloaded
  const file = await editTemplate(staf, o.id, (ws) => { ws.getCell(2, 6).value = 85 })
  await save(staf, o.id, [{ enrollmentId: ea, scores: { tugas: 80 }, before: { tugas: 70 } }])
  const res = await upload(app, IMPORT(o.id), { cookie: staf, file })
  expect([res.status, await res.json()]).toEqual([200, { imported: 1 }])
  expect(await scoresOf(ea)).toMatchObject({ scoreTugas: '80.00', scoreUjian: '85.00' })
  expect((await scoresOf(eb)).scoreUjian).toBeNull()
})

test('an old template that changes a nilai changed since its download is refused, naming the row', async () => {
  const { o, staf, ea } = await twoStudents()
  await save(staf, o.id, [{ enrollmentId: ea, scores: { tugas: 70 } }])
  const file = await editTemplate(staf, o.id, (ws) => { ws.getCell(2, 4).value = 60 })
  await save(staf, o.id, [{ enrollmentId: ea, scores: { tugas: 80 }, before: { tugas: 70 } }])
  for (const dry of [true, false]) {
    const res = await upload(app, IMPORT(o.id, dry), { cookie: staf, file })
    expect(res.status).toBe(422)
    expect((await res.json()).error.details.errors).toEqual([{ row: 2, message: 'Nilai tugas Ayu baru diubah orang lain (sekarang 80). Unduh template lagi, isi ulang, lalu unggah. Tidak ada yang disimpan.' }])
  }
  expect((await scoresOf(ea)).scoreTugas).toBe('80.00')
})

test('the same old template uploaded twice: an earlier upload of the same file is no change by someone else', async () => {
  const { o, staf, ea } = await twoStudents()
  const tugas = await editTemplate(staf, o.id, (ws) => { ws.getCell(2, 4).value = 75 })
  expect(await (await upload(app, IMPORT(o.id), { cookie: staf, file: tugas })).json()).toEqual({ imported: 1 })
  // The same file, UAS filled now too: Tugas 75 is the stored nilai, so it is no change and the UAS goes in
  const { default: Excel } = await import('exceljs')
  const wb = new Excel.Workbook()
  await wb.xlsx.load(await tugas.arrayBuffer() as ExcelJS.Buffer)
  wb.getWorksheet('Data')!.getCell(2, 6).value = 85
  const both = new File([await wb.xlsx.writeBuffer() as ArrayBuffer], 'nilai.xlsx')
  const res = await upload(app, IMPORT(o.id), { cookie: staf, file: both })
  expect([res.status, await res.json()]).toEqual([200, { imported: 1 }])
  expect(await scoresOf(ea)).toMatchObject({ scoreTugas: '75.00', scoreUjian: '85.00' })
})

test('a cell empty at download that someone filled since is refused when the file fills it differently', async () => {
  const { o, staf, ea } = await twoStudents()
  const file = await editTemplate(staf, o.id, (ws) => { ws.getCell(2, 4).value = 60 })
  await save(staf, o.id, [{ enrollmentId: ea, scores: { tugas: 80 } }])
  const res = await upload(app, IMPORT(o.id), { cookie: staf, file })
  expect(res.status).toBe(422)
  expect((await res.json()).error.details.errors).toEqual([{ row: 2, message: expect.stringContaining('baru diubah orang lain (sekarang 80)') }])
  expect((await scoresOf(ea)).scoreTugas).toBe('80.00')
})

// SAK-98: the class's Unduh Excel has the nilai columns too, so it carries the template's mark and downloaded nilai
test('the class Unduh Excel is refused as nilai in another kelas kuliah and goes into its own', async () => {
  const { o, staf, cohort, term, a, ea } = await twoStudents()
  const other = await makeCourse('MK202')
  const o2 = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: other.id, semester: 1 }).returning({ id: classOfferings.id }))
  const e2 = await enroll(o2.id, a.profileId)
  await db.update(enrollments).set({ scoreUjian: '70' }).where(eq(enrollments.id, ea))
  const file = new File([await (await call(app, 'GET', `/api/class-offerings/${o.id}/export`, { cookie: staf })).arrayBuffer()], 'kelas.xlsx')
  const res = await upload(app, IMPORT(o2.id, true), { cookie: staf, file })
  expect(await refusal(res)).toEqual([422, 'WRONG_KELAS_KULIAH', 'File ini untuk MK201 FBS2-26A, bukan kelas kuliah ini. Unduh template dari kelas kuliah ini.'])
  expect((await scoresOf(e2)).scoreUjian).toBeNull()
  expect(await (await upload(app, IMPORT(o.id), { cookie: staf, file })).json()).toEqual({ imported: 0 })
})

// SAK-24: 85% typed in Excel is stored as 0.85; reading it as 0.85 would save a near-zero nilai
test('a score cell formatted as percent is refused; plain and text numbers still go in', async () => {
  const { o, staf, ea } = await twoStudents()
  const file = await sheetFile([HEAD7, ['26FBS2001', '', 0.85, 80, '70', null, null]], 'nilai.xlsx', [[2, 3]])
  const res = await upload(app, IMPORT(o.id), { cookie: staf, file })
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [{ row: 2, column: 'Kehadiran (20%)', message: 'Sel ini berformat persen, jadi Excel menyimpan 85% sebagai 0,85. Ketik angkanya tanpa tanda %.' }]])
  expect([(await scoresOf(ea)).scoreKehadiran, await audits()]).toEqual([null, 0])
  expect((await importSheet(staf, o.id, [['26FBS2001', '', 85, 80, '70', null, null]])).status).toBe(200)
  expect([(await scoresOf(ea)).scoreKehadiran, (await scoresOf(ea)).scoreSikap]).toEqual(['85.00', '70.00'])
})

// UAS was called Ujian, after Praktik, until 2026-12-24: a file downloaded before that still goes in, each nilai to its own component
test('a file from before Ujian was renamed UAS still imports; one with both columns is refused', async () => {
  const { staf, o, ea } = await twoStudents()
  const OLD7 = ['NIM', 'Nama', 'Kehadiran (20%)', 'Tugas (10%)', 'Sikap (10%)', 'Praktik (35%)', 'Ujian (25%)']
  const old = await sheetFile([OLD7, ['26FBS2001', 'Ayu', 80, 70, 90, 60, 75]])
  expect(await (await upload(app, IMPORT(o.id), { cookie: staf, file: old })).json()).toEqual({ imported: 1 })
  expect(await scoresOf(ea)).toMatchObject({ scorePraktik: '60.00', scoreUjian: '75.00' })
  const both = await sheetFile([[...HEAD7, 'Ujian (25%)'], ['26FBS2001', 'Ayu', 80, 70, 90, 75, 60, 50]])
  const res = await upload(app, IMPORT(o.id), { cookie: staf, file: both })
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [{ row: 1, message: 'Kolom "UAS (25%)" ada dua kali' }]])
  expect((await scoresOf(ea)).scoreUjian).toBe('75.00')
})

test('dry run writes nothing and returns the count', async () => {
  const { o, staf, ea } = await twoStudents()
  const res = await importSheet(staf, o.id, [['26FBS2001', '', 1, 2, 3, 5, 4]], true)
  expect([res.status, await res.json()]).toEqual([200, { imported: 1 }])
  expect([(await scoresOf(ea)).scoreUjian, await audits()]).toEqual([null, 0])
})

test('import reads comma decimals and refuses three decimals', async () => {
  const { o, staf, ea } = await twoStudents()
  expect((await importSheet(staf, o.id, [['26FBS2001', '', '54,5', null, null, null, null]])).status).toBe(200)
  expect((await scoresOf(ea)).scoreKehadiran).toBe('54.50')
  const MSG = 'Nilai harus angka 0 sampai 100, paling banyak dua angka di belakang koma'
  const res = await importSheet(staf, o.id, [['26FBS2001', '', '54,555', 101, null, null, null]])
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [
    { row: 2, column: 'Kehadiran (20%)', message: MSG }, { row: 2, column: 'Tugas (10%)', message: MSG },
  ]])
})

test('import accepts left students and refuses removed ones', async () => {
  const { o, staf, ea, eb } = await twoStudents()
  await db.update(enrollments).set({ leftAt: new Date(), leftReason: 'status' }).where(eq(enrollments.id, ea))
  expect((await call(app, 'DELETE', `/api/class-offerings/${o.id}/enrollments/${eb}`, { cookie: staf })).status).toBe(204)
  expect((await importSheet(staf, o.id, [['26FBS2001', '', null, null, null, 60, null]])).status).toBe(200)
  const res = await importSheet(staf, o.id, [['26FBS2002', '', null, null, null, 60, null]])
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [{ row: 2, column: 'NIM', message: 'NIM 26FBS2002 tidak ada di kelas kuliah ini' }]])
})

test('one bad row writes nothing', async () => {
  const { o, staf, ea } = await twoStudents()
  const res = await importSheet(staf, o.id, [['26FBS2001', '', null, null, null, 60, null], ['26FBS2002', '', null, null, null, null, null], ['26FBS2001', '', null, null, null, 70, null]])
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [
    { row: 4, column: 'NIM', message: 'NIM 26FBS2001 muncul lebih dari sekali' },
  ]])
  expect([(await scoresOf(ea)).scoreUjian, await audits()]).toEqual([null, 0])
})

test('import into a Lulus student names the row and writes nothing', async () => {
  const { o, staf, cohort } = await sheetClass()
  const ok = await makeStudent({ cohortId: cohort.id, nim: '26FBS2002', name: 'Budi' })
  const lulus = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001', name: 'Ayu', status: 'lulus' })
  const eo = await enroll(o.id, ok.profileId)
  await enroll(o.id, lulus.profileId)
  const res = await importSheet(staf, o.id, [['26FBS2002', '', null, null, null, 60, null], ['26FBS2001', '', null, null, null, 60, null]])
  expect([res.status, (await res.json()).error.details.errors]).toEqual([422, [{ row: 3, message: MSG_LULUS.replace('Ayu Lestari', 'Ayu') }]])
  expect((await scoresOf(eo)).scoreUjian).toBeNull()
})

test('dosen of another class gets 404, template and import', async () => {
  const { o } = await twoStudents()
  const d = { cookie: await loginAs(app, await makeDosen({ name: 'Bu Lain' })) }
  expect((await call(app, 'GET', TEMPLATE(o.id), { cookie: d.cookie })).status).toBe(404)
  expect((await importSheet(d.cookie, o.id, [['26FBS2001', '', null, null, null, 60, null]])).status).toBe(404)
})

test('Unggah nilai: a dosen in the 14 days after close, refused after them; staff allowed', async () => {
  const { o, staf, term } = await twoStudents().then(async (x) => { await db.update(terms).set({ closedAt: new Date() }).where(eq(terms.id, x.term.id)); return x })
  const d = await teacher(o.id)
  expect((await importSheet(d.cookie, o.id, [['26FBS2001', '', null, null, null, 61, null]])).status).toBe(200)
  await closedDaysAgo(term.id, NILAI_GRACE_DAYS + 1)
  expect(await refusal(await importSheet(d.cookie, o.id, [['26FBS2001', '', null, null, null, 60, null]]))).toEqual([409, 'NILAI_DITUTUP', MSG_TUTUP])
  expect((await importSheet(staf, o.id, [['26FBS2001', '', null, null, null, 60, null]])).status).toBe(200)
})

test('template of a partly graded class uploads: empty rows are skipped, only the filled cell changes', async () => {
  const { o, staf, ea, eb } = await twoStudents()
  await db.update(enrollments).set({ scoreUjian: '70' }).where(eq(enrollments.id, ea))
  const sheet = await readXlsx(await call(app, 'GET', TEMPLATE(o.id), { cookie: staf }))
  defined(sheet[1])[2] = '85' // Kehadiran of Ayu
  const res = await importSheet(staf, o.id, sheet.slice(1))
  expect([res.status, await res.json()]).toEqual([200, { imported: 1 }])
  const a = await scoresOf(ea)
  expect([a.scoreKehadiran, a.scoreUjian, (await scoresOf(eb)).scoreUjian]).toEqual(['85.00', '70.00', null])
  const none = await importSheet(staf, o.id, [['26FBS2002', '', null, null, null, null, null]], true)
  expect([none.status, await none.json()]).toEqual([200, { imported: 0 }])
})

// Progress counts, close preview and the student's nilai per semester
const allScores = (offeringId: string, v: string | null) => db.update(enrollments).set({ scoreKehadiran: v, scoreTugas: v, scoreSikap: v, scorePraktik: v, scoreUjian: v }).where(eq(enrollments.offeringId, offeringId))

async function twoStudentClass() {
  const { cohort, term, o, staf } = await sheetClass()
  const a = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001', name: 'Ayu' })
  const b = await makeStudent({ cohortId: cohort.id, nim: '26FBS2002', name: 'Budi' })
  const ea = await enroll(o.id, a.profileId)
  await enroll(o.id, b.profileId)
  await db.update(enrollments).set({ scoreKehadiran: '80', scoreTugas: '70', scoreSikap: '90', scorePraktik: '60', scoreUjian: '75' }).where(eq(enrollments.id, ea))
  return { cohort, term, o, staf }
}

test('offering list shows nilai 1/2 lengkap', async () => {
  const { term, o, staf } = await twoStudentClass()
  const body = await (await call(app, 'GET', `/api/class-offerings?termId=${term.id}`, { cookie: staf })).json()
  expect(body.items.find((i: { id: string }) => i.id === o.id)).toMatchObject({ nilaiComplete: 1, nilaiTotal: 2 })
})

test('dosen teaching list has the same counts', async () => {
  const { o } = await twoStudentClass()
  const d = await teacher(o.id)
  const body = await (await call(app, 'GET', '/api/me/teaching', { cookie: d.cookie })).json()
  expect(body.items[0]).toMatchObject({ id: o.id, nilaiComplete: 1, nilaiTotal: 2 })
})

test('the dosen\'s list holds the running semester\'s classes and those of a closed one still in its 14 days, each with its semester', async () => {
  const { o, term, staf } = await twoStudentClass()
  const d = await teacher(o.id)
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2027, label: 'B' })
  const next = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const now = firstRow(await db.insert(classOfferings).values({ termId: next.id, cohortId: kelas.id, courseId: (await makeCourse('MK301')).id, semester: 2 }).returning())
  await db.insert(offeringLecturers).values({ offeringId: now.id, userId: d.id })
  const mine = async () => (await (await call(app, 'GET', '/api/me/teaching', { cookie: d.cookie })).json()) as { term: { id: string } | null; items: { id: string; term: { id: string; name: string } }[] }
  // Its meetings are on the Beranda dosen until Tutup, and off it after: their absensi can't be saved any more (SAK-73)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })).status).toBe(200)
  const meetings = async () => ((await (await call(app, 'GET', '/api/me/teaching-meetings', { cookie: d.cookie })).json()) as { items: unknown[] }).items.length
  expect(await meetings()).toBeGreaterThan(0)
  // Closed but still the active one: listed once
  expect((await call(app, 'POST', `/api/terms/${term.id}/close`, { cookie: staf })).status).toBe(200)
  expect((await mine()).items.map((i) => i.id)).toEqual([o.id])
  expect(await meetings()).toBe(0)
  // Still the active one, past its nilai days: no longer the dosen's to finish (SAK-73)
  await closedDaysAgo(term.id, NILAI_GRACE_DAYS + 1)
  expect((await mine()).items).toEqual([])
  await closedDaysAgo(term.id, 0)
  expect((await call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie: staf })).status).toBe(200)
  const both = await mine()
  expect([both.term?.id, both.items.map((i) => [i.id, i.term.name])]).toEqual([next.id, [[now.id, 'Genap 2027/2028'], [o.id, 'Ganjil 2027/2028']]])
  await closedDaysAgo(term.id, NILAI_GRACE_DAYS + 1)
  expect((await mine()).items.map((i) => i.id)).toEqual([now.id])
  // With no running semester, the one in its days still shows
  await closedDaysAgo(term.id, 1)
  await db.update(terms).set({ isActive: false }).where(eq(terms.id, next.id))
  expect(await mine()).toMatchObject({ term: null, items: [{ id: o.id }] })
})

test('the dosen\'s closed semesters still in their nilai days are listed newest first: a Genap before the Ganjil of its year', async () => {
  const d = await makeDosen()
  const kelas = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2026, label: 'A' })
  for (const [kind, code] of [['ganjil', 'MK101'], ['genap', 'MK201']] as const) {
    const term = await makeTerm({ academicYear: 2026, kind, closed: true })
    const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse(code)).id, semester: 1 }).returning())
    await db.insert(offeringLecturers).values({ offeringId: o.id, userId: d.id })
  }
  const { items } = await (await call(app, 'GET', '/api/me/teaching', { cookie: await loginAs(app, d) })).json()
  expect(items.map((i: { course: { code: string } }) => i.course.code)).toEqual(['MK201', 'MK101'])
})

test('close preview lists only classes with missing nilai', async () => {
  const { cohort, term, o, staf } = await twoStudentClass()
  const done = await makeCourse('MK202')
  const full = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: done.id, semester: 1 }).returning({ id: classOfferings.id }))
  const gone = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: cohort.id, courseId: (await makeCourse('MK203')).id, semester: 1, cancelledAt: new Date() }).returning({ id: classOfferings.id }))
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2003' })
  await enroll(full.id, s.profileId)
  await allScores(full.id, '70')
  await enroll(gone.id, s.profileId)
  const res = await call(app, 'GET', `/api/terms/${term.id}/close-preview`, { cookie: staf })
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ incomplete: [{ offeringId: o.id, course: 'Mata Kuliah MK201', kelas: 'FBS2-26A', missing: 1 }] })
})

test('student course nilai groups by semester and marks the retake that counts', async () => {
  const { cohort, term, o, staf } = await sheetClass()
  const past = await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })
  const future = await makeTerm({ academicYear: 2028, kind: 'ganjil' })
  const first = firstRow(await db.insert(classOfferings).values({ termId: past.id, cohortId: cohort.id, courseId: defined((await db.select().from(classOfferings).where(eq(classOfferings.id, o.id)))[0]).courseId, semester: 1 }).returning({ id: classOfferings.id }))
  const other = await makeCourse('MK202')
  const later = firstRow(await db.insert(classOfferings).values({ termId: future.id, cohortId: cohort.id, courseId: other.id, semester: 2 }).returning({ id: classOfferings.id }))
  const s = await makeStudent({ cohortId: cohort.id, nim: '26FBS2001' })
  const e1 = await enroll(first.id, s.profileId)
  const e2 = await enroll(o.id, s.profileId)
  const e3 = await enroll(later.id, s.profileId)
  await allScores(first.id, '40')
  await allScores(o.id, '80')
  const res = await call(app, 'GET', `/api/students/${s.profileId}/course-nilai`, { cookie: staf })
  expect(res.status).toBe(200)
  const { terms: t } = await res.json()
  // A semester that hasn't started takes no nilai and counts for nothing, so it is left out (its classes show on the
  // student's Kelas kuliah list instead)
  expect(t.map((x: { termId: string; semester: number }) => [x.termId, x.semester])).toEqual([[past.id, 1], [term.id, 1]])
  expect(t.map((x: { courses: unknown[] }) => x.courses)).toEqual([
    [{ enrollmentId: e1, code: 'MK201', name: expect.any(String), sks: expect.any(Number), level: 'd2', final: 40, counts: false, scoredAt: null }],
    [{ enrollmentId: e2, code: 'MK201', name: expect.any(String), sks: expect.any(Number), level: 'd2', final: 80, counts: true, scoredAt: null }],
  ])
  expect(t.flatMap((x: { courses: { enrollmentId: string }[] }) => x.courses.map((c) => c.enrollmentId))).not.toContain(e3)
})

// An empty row (no component entered) joined after the pass (a run before the dosen finished last semester's
// nilai) is no retake; a newer row with any nilai, a 0 too, is one
test('a newer row of a course with no nilai at all doesn\'t replace a passed one; one with any nilai does', async () => {
  const mk = await makeCourse('MK301')
  const [t1, t2, t3] = [await makeTerm({ academicYear: 2025, kind: 'ganjil', closed: true }), await makeTerm({ academicYear: 2025, kind: 'genap', closed: true }), await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })]
  const staf = await cookieFor(app)
  let n = 0
  const rows = async (scores: (number | null | 'one')[]) => {
    const s = await makeStudent({ jurusan: 'FBS', level: 'd2', nim: `25FBS20${String(++n).padStart(2, '0')}` })
    const ids: string[] = []
    for (const [i, score] of scores.entries()) {
      const { enrollmentId } = await tookCourse(s.profileId, { courseId: mk.id, termId: defined([t1, t2, t3][i]).id, score: score === 'one' ? null : score })
      if (score === 'one') await db.update(enrollments).set({ scoreUjian: '70' }).where(eq(enrollments.id, enrollmentId))
      ids.push(enrollmentId)
    }
    const card = (await (await call(app, 'GET', `/api/students/${s.profileId}/course-nilai`, { cookie: staf })).json()).terms
      .flatMap((t: { courses: { enrollmentId: string; counts: boolean }[] }) => t.courses).filter((c: { counts: boolean }) => c.counts).map((c: { enrollmentId: string }) => ids.indexOf(c.enrollmentId))
    return [(await courseGaps(db, s.profileId)).map((g) => g.final), card]
  }
  expect(await rows([80, null])).toEqual([[], [0]])
  expect(await rows([80, 0])).toEqual([[0], [1]])
  expect(await rows([80, 'one'])).toEqual([[null], [1]])
  expect(await rows([80, 0, null])).toEqual([[0], [1]])
  expect(await rows([0, null])).toEqual([[null], [1]])
  // Neither row has a final (the older one only some components): the newest counts (SAK-26)
  expect(await rows(['one', null])).toEqual([[null], [1]])
})

test('unknown profile id is 404', async () => {
  const staf = await cookieFor(app)
  expect((await call(app, 'GET', `/api/students/${randomUUID()}/course-nilai`, { cookie: staf })).status).toBe(404)
  expect((await call(app, 'GET', `/api/terms/${randomUUID()}/close-preview`, { cookie: staf })).status).toBe(404)
})

test('course-nilai and close-preview are staff only', async () => {
  const { term, student } = await setup()
  const dosen = await cookieFor(app, 'dosen')
  expect((await call(app, 'GET', `/api/students/${student.profileId}/course-nilai`, { cookie: dosen })).status).toBe(403)
  expect((await call(app, 'GET', `/api/terms/${term.id}/close-preview`, { cookie: dosen })).status).toBe(403)
  // Pimpinan reads the student page's Nilai mata kuliah
  expect((await call(app, 'GET', `/api/students/${student.profileId}/course-nilai`, { cookie: await cookieFor(app, 'pimpinan') })).status).toBe(200)
})
