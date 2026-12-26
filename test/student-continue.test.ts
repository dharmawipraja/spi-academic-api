import { and, eq, isNull, like, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { classOfferings, enrollments } from '../src/modules/offerings/schema.ts'
import { heldRow } from '../src/modules/students/classes.ts'
import { courseGaps } from '../src/modules/offerings/nilai-math.ts'
import { checkData } from '../src/db/invariants.ts'
import { periodsOf } from '../src/modules/students/periods.ts'
import { cohortMemberships, statusPeriods, studentProfiles, students } from '../src/modules/students/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import type { Role } from '../src/types.ts'
import { syncKasir } from '../src/modules/kasir/service.ts'
import { call, cookieFor, jurusanId, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, profileOf, setStatus } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

// Angkatan is required, so the body carries it
const lanjut = async (id: string, over: object = {}, role: Role = 'staf_akademik') =>
  call(app, 'POST', `/api/students/${id}/continue`, { cookie: await cookieFor(app, role), json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2027, angkatan: 27, ...over } })
const d1 = (over: Partial<Parameters<typeof makeStudent>[0]> = {}) => makeStudent({ nim: '25FBS1001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1', gender: 'p', intakeYear: 2025, ...over })
const profile = profileOf
const periods = async (id: string) => (await periodsOf(db, id)).map((p) => [p.status, p.startedOn, p.reason])
// The Cuti a d1({ status: 'cuti' }) begins with, given its reason
const sakit = (id: string) => db.update(statusPeriods).set({ reason: 'Sakit' }).where(eq(statusPeriods.studentProfileId, id))
const openKelas = (id: string) => db.select().from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
const refused = async (res: Response, status: number, code: string) => expect([res.status, (await res.json()).error.code]).toEqual([status, code])
const today = () => witaDate(new Date())

test('before Lulus: D1 closes as Naik program and D2 starts In house', async () => {
  const fbs = await jurusanId('FBS')
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025 })
  const s = await d1({ cohortId: kelasA.id, statusSince: '2025-08-01' })
  const res = await lanjut(s.profileId)
  expect(res.status).toBe(201)
  const d2 = await res.json()
  expect(d2).toMatchObject({ userId: s.userId, nim: '25FBS1001', level: 'd2', status: 'in_house', statusSince: today() })
  expect(await profile(s.profileId)).toMatchObject({ status: 'naik_program', statusSince: today(), statusReason: null })
  // The In house period stays under it, for the undo
  expect(await periods(s.profileId)).toEqual([['naik_program', today(), null], ['in_house', '2025-08-01', null]])
  expect(await openKelas(s.profileId)).toHaveLength(0)
  expect(defined(await profile(d2.id)).previousProfileId).toBe(s.profileId)
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continued')))
  expect([log.entityId, log.before]).toEqual([d2.id, { profileId: s.profileId, level: 'd1', jurusanId: fbs, status: 'in_house', statusSince: '2025-08-01', statusReason: null, cohortId: kelasA.id }])
  expect(log.after).toEqual({ nim: '25FBS1001', level: 'd2', jurusanId: fbs, intakeYear: 2027, intakeWave: 'reguler', angkatan: 27, cohortId: null })
})

test('Lanjut program needs the new program\'s Angkatan', async () => {
  const s = await d1()
  expect((await lanjut(s.profileId, { angkatan: undefined })).status).toBe(422)
  expect((await lanjut(s.profileId, { angkatan: null })).status).toBe(422)
  expect(defined(await profile(s.profileId)).status).toBe('in_house')
})

test('from Cuti keeps what is needed to undo it', async () => {
  const s = await d1({ status: 'cuti', statusSince: '2026-02-01' })
  await sakit(s.profileId)
  expect((await lanjut(s.profileId)).status).toBe(201)
  expect(await periods(s.profileId)).toEqual([['naik_program', today(), null], ['cuti', '2026-02-01', 'Sakit']])
})

test('after Lulus: D1 stays Lulus', async () => {
  const s = await d1({ status: 'lulus', statusSince: '2026-10-01', totalFee: 1000, outstandingBalance: 400 })
  await db.update(students).set({ nik: '5171014501070001' }).where(eq(students.id, s.studentId))
  const candidate = await makeCandidate({ profileId: s.profileId, feePaid: true })
  const before = await profile(s.profileId)
  const { id: cohortId } = await makeCohort({ level: 'd2', intakeYear: 2027 })
  const res = await lanjut(s.profileId, { angkatan: 27, cohortId })
  expect(res.status).toBe(201)
  const d2 = await res.json()
  expect(d2).toMatchObject({
    userId: s.userId, nim: '25FBS1001', nik: '5171014501070001', name: 'Ayu Lestari', gender: 'p', level: 'd2', intakeYear: 2027, angkatan: 27,
    status: 'in_house', statusSince: today(), statusReason: null, totalFee: 1000, paidAmount: 600, cohort: { id: cohortId }, ojtPartner: null, supervisor: null, alumni: null, graduation: null,
  })
  expect(await profile(s.profileId)).toEqual(before)
  expect((await db.select().from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, s.profileId)))[0]).toEqual(candidate)
  expect(defined(await profile(d2.id)).previousProfileId).toBe(s.profileId)
  // Both entries show in the list under the one NIM
  const list = await (await call(app, 'GET', '/api/students?search=25FBS1001', { cookie: await cookieFor(app) })).json()
  expect(list.items.map((x: { level: string; status: string }) => [x.level, x.status]).sort()).toEqual([['d1', 'lulus'], ['d2', 'in_house']])
})

test('skipping a level is allowed', async () => {
  const s = await d1()
  const res = await lanjut(s.profileId, { level: 'd3' })
  expect([res.status, (await res.json()).level]).toEqual([201, 'd3'])
})

test('refusals', async () => {
  const counts = async () => [(await db.select().from(studentProfiles)).length, (await db.select().from(auditLogs).where(like(auditLogs.action, 'student.%'))).length]
  const refuses = async (id: string, body: object, status: number, code: string) => {
    const before = await counts()
    await refused(await lanjut(id, body), status, code)
    expect(await counts(), code).toEqual(before)
  }
  const training = await makeStudent({ nim: '26FBS9001', jurusan: 'FBS', level: 'd1', status: 'training' })
  await refuses(training.profileId, {}, 409, 'TRAINING_IN_PROGRESS')
  const keluar = await makeStudent({ nim: '26FBS9002', jurusan: 'FBS', level: 'd1', status: 'keluar' })
  await refuses(keluar.profileId, {}, 409, 'NOT_CONTINUABLE')
  const inHouse = await d1()
  await refuses(inHouse.profileId, { level: 'd1' }, 400, 'PROGRAM_ORDER')
  await refuses(inHouse.profileId, { jurusanId: await jurusanId('HK') }, 400, 'PROGRAM_ORDER')
  await refuses(inHouse.profileId, { jurusanId: crypto.randomUUID() }, 400, 'PROGRAM_ORDER')
  const { id: other } = await makeCohort({ level: 'd2', intakeYear: 2026 })
  await refuses(inHouse.profileId, { cohortId: other }, 400, 'COHORT_MISMATCH')
  await refuses(crypto.randomUUID(), {}, 404, 'STUDENT_NOT_FOUND')
  // A Lulus D1 that already went on to D2: only the newest entry continues
  const lulus = await makeStudent({ nim: '25FBS1002', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  expect((await lanjut(lulus.profileId)).status).toBe(201)
  await refuses(lulus.profileId, { level: 'd3' }, 409, 'NOT_NEWEST_PROGRAM')
  // A program the student already holds, entered on its own: one entry per program
  const held = await makeStudent({ nim: '25FBS1003', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  await makeStudent({ nim: '25FBS1003', jurusan: 'FBS', level: 'd2', status: 'keluar', userId: held.userId })
  await refuses(held.profileId, {}, 400, 'SAME_PROGRAM')
  expect((await lanjut(inHouse.profileId, { level: 's2' })).status).toBe(422)
  for (const role of ['pimpinan', 'admin_sistem', 'dosen'] as const) expect((await lanjut(inHouse.profileId, {}, role)).status).toBe(403)
  expect(defined(await profile(inHouse.profileId)).status).toBe('in_house')
})

test('upgrade leaves the D1 kelas and its classes from the active term on', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const past = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  const kelasB = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'B' })
  const kelasD2 = await makeCohort({ level: 'd2', intakeYear: 2027, label: 'A' })
  const [mk1, mk2, mk3] = [await makeCourse('MK101'), await makeCourse('MK201'), await makeCourse('MK301')]
  await makePackage({ level: 'd1', semester: 1, courseIds: [mk1.id] })
  await makePackage({ level: 'd2', semester: 1, courseIds: [mk2.id] })
  const s = await d1({ cohortId: kelasA.id })
  // A D2 member on magang gives kelasD2 its kurikulum before the upgrade (a kelas with no In house or Training students gets no classes)
  await setStatus((await makeStudent({ cohortId: kelasD2.id, level: 'd2', nim: '27FBS2099' })).profileId, 'training')
  const gen = await call(app, 'POST', '/api/class-offerings/generate', { cookie: await cookieFor(app), json: { termId: term.id, cohorts: [{ cohortId: kelasA.id, semester: 1 }, { cohortId: kelasD2.id, semester: 1 }] } })
  expect(gen.status).toBe(200)
  // A class added by hand from another kelas this term, and one from a term that is over
  const handAdded = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasB.id, courseId: mk3.id, semester: 1 }).returning())
  const old = firstRow(await db.insert(classOfferings).values({ termId: past.id, cohortId: kelasA.id, courseId: mk1.id, semester: 1 }).returning())
  await db.insert(enrollments).values([{ studentProfileId: s.profileId, offeringId: handAdded.id }, { studentProfileId: s.profileId, offeringId: old.id }])

  const res = await lanjut(s.profileId, { cohortId: kelasD2.id })
  expect(res.status).toBe(201)
  const d2 = await res.json()
  // Held rows: the active term's, the kelas's and the one added by hand, stay on their sheets marked status (decided
  // 2026-11-29: they still count for the D2 entry's Luluskan); the term that is over is history
  const classes = (profileId: string) => db.select({ termId: classOfferings.termId, cohortId: classOfferings.cohortId }).from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(and(eq(enrollments.studentProfileId, profileId), heldRow))
  expect(await openKelas(s.profileId)).toHaveLength(0)
  const held = await classes(s.profileId)
  expect(held).toHaveLength(3)
  expect(held).toEqual(expect.arrayContaining([{ termId: past.id, cohortId: kelasA.id }, { termId: term.id, cohortId: kelasA.id }, { termId: term.id, cohortId: kelasB.id }]))
  expect(await classes(d2.id)).toEqual([{ termId: term.id, cohortId: kelasD2.id }])
  expect(d2.cohort.id).toBe(kelasD2.id)
})

test('upgrade with classes and no active term is refused', async () => {
  const term = await makeTerm({ isActive: false })
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025 })
  const s = await d1({ cohortId: kelasA.id })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasA.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id })
  await refused(await lanjut(s.profileId), 409, 'NO_ACTIVE_TERM')
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continued'))).toHaveLength(0)
  expect(await periods(s.profileId)).toEqual([['in_house', null, null]])
  expect(await openKelas(s.profileId)).toHaveLength(1)
  expect(await db.select().from(studentProfiles).where(eq(studentProfiles.studentId, s.studentId))).toHaveLength(1)
})

test('Lanjut program leaves the payment account as it is, and refuses one in the body', async () => {
  const s = await d1({ totalFee: 1000, outstandingBalance: 400 })
  expect((await lanjut(s.profileId, { totalFee: 3000 })).status).toBe(422)
  const res = await lanjut(s.profileId)
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ totalFee: 1000, paidAmount: 600, outstandingBalance: 400 })
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continued')))
  expect(log.before).not.toHaveProperty('totalFee')
  expect(log.after).not.toHaveProperty('totalFee')
})

test('Naik program is locked', async () => {
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025 })
  const s = await d1()
  expect((await lanjut(s.profileId)).status).toBe(201)
  const cookie = await cookieFor(app)
  const patch = (json: object) => call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json })
  await refused(await patch({ status: 'in_house' }), 409, 'STATUS_LOCKED')
  await refused(await patch({ level: 'd3' }), 409, 'PROGRAM_LOCKED')
  // A Naik program entry has no kelas, so it can't be put back in one
  await refused(await patch({ cohortId: kelasA.id }), 409, 'PROGRAM_LOCKED')
  const bulk = await call(app, 'POST', '/api/students/bulk-status', { cookie, json: { target: { ids: [s.profileId] }, status: 'keluar', reason: 'Pindah' } })
  expect(await bulk.json()).toEqual({ changed: 0, changedIds: [], skipped: [{ id: s.profileId, nim: '25FBS1001', name: 'Ayu Lestari', reason: 'STATUS_LOCKED', message: 'Sudah Naik program, jadi statusnya tidak diubah di sini. Ubah status di data programnya yang baru.' }] })
  expect(defined(await profile(s.profileId)).status).toBe('naik_program')
  // What belongs to the person stays editable from any of their entries
  expect((await (await patch({ name: 'Ayu Lestari Dewi' })).json()).name).toBe('Ayu Lestari Dewi')
})

// A bulk status skip is one per program entry (its id), so the screen keeps exactly those ticked; Status alumni still names the student once
test('bulk status and Status alumni name each skipped entry, also two entries of one student', async () => {
  const cookie = await cookieFor(app)
  const s = await d1({ status: 'lulus' })
  const d2 = await (await lanjut(s.profileId)).json()
  const d3 = await (await lanjut(d2.id, { level: 'd3' })).json()
  const res = await call(app, 'POST', '/api/students/bulk-status', { cookie, json: { target: { ids: [s.profileId, d2.id] }, status: 'cuti', reason: 'Sakit' } })
  expect(await res.json()).toMatchObject({ changed: 0, skipped: [{ id: s.profileId, reason: 'STATUS_LOCKED' }, { id: d2.id, reason: 'STATUS_LOCKED' }].sort((a, b) => a.id.localeCompare(b.id)) })
  // Naik program D2 and In house D3: neither is Lulus
  const alumni = await call(app, 'POST', '/api/students/alumni-status', { cookie, json: { target: { ids: [d2.id, d3.id] }, alumniStatus: 'alumni', workplace: null, since: '2026-01-05' } })
  expect(await alumni.json()).toEqual({ changed: 0, skipped: [
    { id: d2.id, nim: '25FBS1001', name: 'Ayu Lestari', reason: 'BUKAN_LULUS', message: 'Sudah Naik program. Status alumni diisi di data programnya yang terakhir, setelah Lulus.' },
    { id: d3.id, nim: '25FBS1001', name: 'Ayu Lestari', reason: 'BUKAN_LULUS', message: 'Statusnya In house. Status alumni hanya untuk mahasiswa yang sudah Lulus.' },
  ].sort((a, b) => a.id.localeCompare(b.id)) })
})

test('a continued entry stays above the one it came from, in the same jurusan', async () => {
  const s = await d1()
  const d2 = await (await lanjut(s.profileId)).json()
  const cookie = await cookieFor(app)
  const patch = (json: object) => call(app, 'PATCH', `/api/students/${d2.id}`, { cookie, json })
  await refused(await patch({ jurusanId: await jurusanId('HK') }), 400, 'PROGRAM_ORDER')
  await refused(await patch({ level: 'd1' }), 400, 'PROGRAM_ORDER')
  expect((await (await patch({ level: 'd3' })).json()).level).toBe('d3')
})

test('Urungkan lulus is refused once a later program exists', async () => {
  const s = await d1({ status: 'lulus' })
  await makeCandidate({ profileId: s.profileId })
  expect((await lanjut(s.profileId)).status).toBe(201)
  const res = await call(app, 'POST', '/api/magang/lulus/undo', { cookie: await cookieFor(app), json: { ids: [s.profileId] } })
  expect(await res.json()).toMatchObject({ changed: 0, skipped: [{ reason: 'UNDO_LATER_PROGRAM' }] })
  expect(defined(await profile(s.profileId)).status).toBe('lulus')
})

test('login after upgrade', async () => {
  const cookie = await cookieFor(app)
  const login = (nim: string, password: string) => call(app, 'POST', '/api/auth/login', { json: { identifier: nim, password } })
  const leave = (id: string) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json: { status: 'keluar', statusReason: 'Pindah' } })

  const s = await d1()
  const d2 = await (await lanjut(s.profileId)).json()
  expect((await login('25FBS1001', s.password)).status).toBe(200)
  expect((await leave(d2.id)).status).toBe(200)
  // Upgraded, then left the higher program: gone from SPI without graduating
  expect((await login('25FBS1001', s.password)).status).toBe(401)

  // Graduated D1, then left D2: a graduate keeps access
  const t = await makeStudent({ nim: '25FBS1002', jurusan: 'FBS', level: 'd1', status: 'lulus' })
  const t2 = await (await lanjut(t.profileId)).json()
  expect((await leave(t2.id)).status).toBe(200)
  expect((await login('25FBS1002', t.password)).status).toBe(200)
})

test('two Lanjut program at once make one entry', async () => {
  // On a Lulus D1, whose status the first Lanjut leaves as it is, the second request reaches the newest-entry check
  const s = await d1({ status: 'lulus' })
  const cookie = await cookieFor(app)
  const json = { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2027, angkatan: 27 }
  const answers = await Promise.all([1, 2].map(() => call(app, 'POST', `/api/students/${s.profileId}/continue`, { cookie, json })))
  expect(answers.map((r) => r.status).sort()).toEqual([201, 409])
  expect((await answers.find((r) => r.status === 409)!.json()).error.code).toBe('NOT_NEWEST_PROGRAM')
  expect(await db.select().from(studentProfiles).where(eq(studentProfiles.studentId, s.studentId))).toHaveLength(2)
})

test('a Total bayar raised for the next program does not hold back the finished program\'s wisuda', async () => {
  const cookie = await cookieFor(app)
  const s = await d1({ status: 'lulus', totalFee: 1000 })
  const round = await makeRound({ registrationClosesOn: '2026-01-05', ceremonyAt: '2026-01-10T02:00:00.000Z' })
  const c = await makeCandidate({ profileId: s.profileId, roundId: round.id, feePaid: true })
  expect((await lanjut(s.profileId)).status).toBe(201)
  // Kasir raises the total for the next program
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: '25FBS1001', name: 'Ayu Lestari', totalFee: 3000, paidAmount: 1000 }]
  expect(await syncKasir()).toBe(true)
  // The student owes 2000 now, so they stay Terdaftar only because the program is finished
  expect((await db.select().from(students).where(eq(students.id, s.studentId)))[0]).toMatchObject({ totalFee: 3000, outstandingBalance: 2000 })
  const wordOf = async () => defined((await db.select({ word: wisudaStatus.word }).from(wisudaStatus).where(eq(wisudaStatus.recordId, c.id)))[0]).word
  expect(await wordOf()).toBe('terdaftar')
  const close = await call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie, json: { hadir: [c.id] } })
  expect([close.status, (await close.json()).diwisuda]).toEqual([200, 1])
  expect(await wordOf()).toBe('sudah_diwisuda')
})

test('one NIM, one person: another student cannot take it, by the form or in the database', async () => {
  // Neither student is in kasir, so their NIMs aren't locked to kasir's
  const s = await d1({ status: 'lulus', totalFee: null })
  const cookie = await cookieFor(app)
  const res = await call(app, 'POST', '/api/students', { cookie, json: { nim: '25fbs1001', name: 'Orang Lain', gender: 'l', birthPlace: 'Denpasar', birthDate: '2005-07-16', intakeYear: 2026, angkatan: 26, level: 'd1', jurusanId: await jurusanId('FBS'), phone: '081234567890' } })
  expect([res.status, (await res.json()).error.code]).toEqual([409, 'NIM_TAKEN'])
  await expect(makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2' })).rejects.toMatchObject({ cause: { constraint_name: 'students_nim_unique' } })

  // The NIM is the student's, whichever entry it is edited from, and never someone else's
  const d2 = await (await lanjut(s.profileId)).json()
  const else1 = await makeStudent({ nim: '26FBS2002', jurusan: 'FBS', level: 'd1', totalFee: null })
  const patch = (id: string, nim: string) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json: { nim } })
  expect((await (await patch(else1.profileId, '25FBS1001')).json()).error.code).toBe('NIM_TAKEN')
  expect((await (await patch(d2.id, '26FBS2002')).json()).error.code).toBe('NIM_TAKEN')
  expect((await (await patch(d2.id, '27FBS2001')).json()).nim).toBe('27FBS2001')
  expect((await (await patch(s.profileId, '25FBS1001')).json()).nim).toBe('25FBS1001')
})

const cancel = async (id: string) => call(app, 'POST', `/api/students/${id}/cancel-continue`, { cookie: await cookieFor(app) })
const classesOf = (profileId: string) => db.select({ termId: classOfferings.termId, cohortId: classOfferings.cohortId }).from(enrollments)
  .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(and(eq(enrollments.studentProfileId, profileId), heldRow))

test('cancel after an upgrade from In house restores D1', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await d1({ cohortId: kelasA.id, statusSince: '2025-08-01' })
  const gen = await call(app, 'POST', '/api/class-offerings/generate', { cookie: await cookieFor(app), json: { termId: term.id, cohorts: [{ cohortId: kelasA.id, semester: 1 }] } })
  expect(gen.status).toBe(200)
  const classes = await classesOf(s.profileId)
  expect(classes).toHaveLength(1)
  const d2 = await (await lanjut(s.profileId)).json()
  // The class stays on its sheet, marked status (decided 2026-11-29)
  expect(await classesOf(s.profileId)).toEqual(classes)
  const res = await cancel(d2.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: s.profileId, status: 'in_house', statusSince: '2025-08-01', cohort: { id: kelasA.id } })
  expect(await classesOf(s.profileId)).toEqual(classes)
  expect(await profile(d2.id)).toBeUndefined()
  expect(await periods(s.profileId)).toEqual([['in_house', '2025-08-01', null]])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continue_cancelled')))
  expect([log.entityId, log.before, log.after]).toEqual([s.profileId, { profileId: d2.id, level: 'd2' }, { status: 'in_house', statusSince: '2025-08-01' }])
  // The Naik program step marks the class left (student.classes_followed); Lanjut program itself moves nothing more
  const up = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continued')))
  expect(up.after).not.toHaveProperty('classesLeft')
  const followed = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'student.classes_followed'), eq(auditLogs.entityId, s.profileId)))
  expect(followed.map((l) => l.after)).toContainEqual(expect.objectContaining({ from: 'in_house', to: 'naik_program', classesLeft: expect.arrayContaining([expect.any(String)]) }))
  // The undo brings it back the same way, as the step back to In house
  expect(followed.map((l) => l.after)).toContainEqual(expect.objectContaining({ from: 'naik_program', to: 'in_house', classesJoined: expect.arrayContaining([expect.any(String)]) }))
})

test('cancel after an upgrade from Cuti restores the reason', async () => {
  const s = await d1({ status: 'cuti', statusSince: '2026-02-01' })
  await sakit(s.profileId)
  const d2 = await (await lanjut(s.profileId)).json()
  expect((await cancel(d2.id)).status).toBe(200)
  expect(await profile(s.profileId)).toMatchObject({ status: 'cuti', statusSince: '2026-02-01', statusReason: 'Sakit' })
})

test('cancel after an upgrade from Cuti in a kelas gives the kelas back, without its classes', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await d1({ cohortId: kelasA.id, status: 'cuti', statusSince: '2026-02-01' })
  await sakit(s.profileId)
  // A D1 member on magang gives kelas A its classes (Cuti members don't, SPI 2026-11-27)
  await setStatus((await makeStudent({ cohortId: kelasA.id, level: 'd1', nim: '25FBS1099' })).profileId, 'training')
  // Kelas A has classes this semester; only an In house student is put in them
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie: await cookieFor(app), json: { termId: term.id, cohorts: [{ cohortId: kelasA.id, semester: 1 }] } })).status).toBe(200)
  expect(await db.select().from(classOfferings).where(eq(classOfferings.cohortId, kelasA.id))).toHaveLength(1)
  const d2 = await (await lanjut(s.profileId)).json()
  const res = await cancel(d2.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ status: 'cuti', statusSince: '2026-02-01', statusReason: 'Sakit', cohort: { id: kelasA.id } })
  expect(await classesOf(s.profileId)).toEqual([])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continue_cancelled')))
  expect(log.after).toEqual({ status: 'cuti', statusSince: '2026-02-01' })
})

// The undo finds the kelas by the moment Lanjut program ended it, so an earlier move or a kelas left before doesn't mislead it
test.each<[string, ('A' | 'B' | null)[], 'A' | 'B' | null]>([
  ['moved from A to B', ['B'], 'B'],
  ['moved to B and back to A', ['B', 'A'], 'A'],
  ['taken out of A', [null], null],
])('cancel puts a student %s back where Lanjut program found them, a second time too', async (_, moves, back) => {
  const cookie = await cookieFor(app)
  const kelas = { A: (await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })).id, B: (await makeCohort({ level: 'd1', intakeYear: 2025, label: 'B' })).id }
  const s = await d1({ cohortId: kelas.A })
  for (const to of moves) expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: to && kelas[to] } })).status).toBe(200)
  const memberships = () => db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, s.profileId)).orderBy(cohortMemberships.startedAt)
  const before = await memberships()
  for (let time = 1; time <= 2; time++) {
    const d2 = await (await lanjut(s.profileId)).json()
    expect(await openKelas(s.profileId)).toHaveLength(0)
    const res = await cancel(d2.id)
    expect(res.status).toBe(200)
    expect((await res.json()).cohort?.id ?? null).toBe(back && kelas[back])
    expect(await memberships()).toEqual(before)
  }
})

test('cancel gives no kelas back once the kelas left is deleted, not the one before it', async () => {
  const cookie = await cookieFor(app)
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  const kelasB = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'B' })
  const s = await d1({ cohortId: kelasA.id })
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: kelasB.id } })).status).toBe(200)
  const d2 = await (await lanjut(s.profileId)).json()
  expect((await call(app, 'DELETE', `/api/cohorts/${kelasB.id}`, { cookie })).status).toBe(204)
  const res = await cancel(d2.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: s.profileId, status: 'in_house', cohort: null })
})

test('cancel gives no kelas back once Tahun masuk no longer fits it', async () => {
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  const s = await d1({ cohortId: kelasA.id })
  const d2 = await (await lanjut(s.profileId)).json()
  // Tahun masuk stays editable on a Naik program entry
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { intakeYear: 2024 } })).status).toBe(200)
  const res = await cancel(d2.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: s.profileId, status: 'in_house', intakeYear: 2024, cohort: null })
  expect(await openKelas(s.profileId)).toHaveLength(0)
})

test('cancel into no kelas, as Tahun masuk no longer fits, keeps the classes D1 left marked, their nilai still counting', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelasA = await makeCohort({ level: 'd1', intakeYear: 2025, label: 'A' })
  await makePackage({ level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
  const s = await d1({ cohortId: kelasA.id })
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie: await cookieFor(app), json: { termId: term.id, cohorts: [{ cohortId: kelasA.id, semester: 1 }] } })).status).toBe(200)
  // One component given: the final stays empty, so courseGaps names the course only while its row counts
  await db.update(enrollments).set({ scoreTugas: '80' }).where(eq(enrollments.studentProfileId, s.profileId))
  const d2 = await (await lanjut(s.profileId)).json()
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { intakeYear: 2024 } })).status).toBe(200)
  expect((await cancel(d2.id)).status).toBe(200)
  expect(await db.select({ leftReason: enrollments.leftReason, scoreTugas: enrollments.scoreTugas }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId))).toEqual([{ leftReason: 'status', scoreTugas: '80.00' }])
  expect(await courseGaps(db, s.profileId)).toEqual([{ code: 'MK101', name: 'Mata Kuliah MK101', final: null }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
  // Put into a kelas that fits, with its own class of the course: the marked row moves on and its nilai follows, as on a kelas move
  const kelasB = await makeCohort({ level: 'd1', intakeYear: 2024, label: 'B' })
  await makeStudent({ cohortId: kelasB.id, level: 'd1', nim: '24FBS1099', intakeYear: 2024 })
  expect((await call(app, 'POST', '/api/class-offerings/generate', { cookie: await cookieFor(app), json: { termId: term.id, cohorts: [{ cohortId: kelasB.id, semester: 1 }] } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: await cookieFor(app), json: { cohortId: kelasB.id } })).status).toBe(200)
  expect(await db.select({ cohortId: classOfferings.cohortId, leftReason: enrollments.leftReason, scoreTugas: enrollments.scoreTugas }).from(enrollments)
    .innerJoin(classOfferings, eq(classOfferings.id, enrollments.offeringId)).where(eq(enrollments.studentProfileId, s.profileId)).orderBy(enrollments.leftReason)).toEqual([{ cohortId: kelasA.id, leftReason: 'moved', scoreTugas: '80.00' }, { cohortId: kelasB.id, leftReason: null, scoreTugas: '80.00' }])
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name)).toEqual([])
})

test('cancel after Lulus leaves D1 untouched', async () => {
  const s = await d1({ status: 'lulus', statusSince: '2026-10-01' })
  const before = await profile(s.profileId)
  const d2 = await (await lanjut(s.profileId)).json()
  expect((await cancel(d2.id)).status).toBe(200)
  expect(await profile(s.profileId)).toEqual(before)
  expect(await db.select().from(studentProfiles).where(eq(studentProfiles.studentId, s.studentId))).toHaveLength(1)
})

test('cancel refused once the new program is in use', async () => {
  const term = await makeTerm({ isActive: true })
  const kelasD2 = await makeCohort({ level: 'd2', intakeYear: 2027 })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasD2.id, courseId: (await makeCourse('MK201')).id, semester: 1 }).returning())
  const a = await d1()
  const withClass = await (await lanjut(a.profileId)).json()
  // Added by hand: staff chose it, so it isn't undone with the program
  await db.insert(enrollments).values({ studentProfileId: withClass.id, offeringId: o.id, source: 'manual' })
  await refused(await cancel(withClass.id), 409, 'CONTINUE_IN_USE')
  const b = await d1({ nim: '25FBS1002' })
  const placed = await (await lanjut(b.profileId)).json()
  const started = await call(app, 'POST', '/api/magang/start', { cookie: await cookieFor(app), json: { target: { ids: [placed.id] }, ojtPartnerId: (await makePartner('Hotel A')).id, supervisorId: (await makeDosen()).id } })
  expect((await started.json()).changed).toBe(1)
  await refused(await cancel(placed.id), 409, 'CONTINUE_IN_USE')
  // Back from that magang: In house again, but the magang stays on the new program
  expect((await (await call(app, 'POST', '/api/magang/return', { cookie: await cookieFor(app), json: { target: { ids: [placed.id] } } })).json()).changed).toBe(1)
  await refused(await cancel(placed.id), 409, 'CONTINUE_IN_USE')
  const c = await d1({ nim: '25FBS1003' })
  const cuti = await (await lanjut(c.profileId)).json()
  await setStatus(cuti.id, 'cuti', 'Sakit')
  await refused(await cancel(cuti.id), 409, 'CONTINUE_IN_USE')
  // Nothing changed in the refused ones
  expect(await profile(a.profileId)).toMatchObject({ status: 'naik_program' })
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continue_cancelled'))).toHaveLength(0)
})

test('cancel after Lulus refused once the new program has a row in a closed semester (audit 2026-12-08)', async () => {
  const term = await makeTerm({ closed: true })
  const kelasD2 = await makeCohort({ level: 'd2', intakeYear: 2027 })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasD2.id, courseId: (await makeCourse('MK201')).id, semester: 1 }).returning())
  const s = await d1({ status: 'lulus', statusSince: '2026-10-01' })
  const d2 = await (await lanjut(s.profileId)).json()
  // Joined by its kelas, no nilai yet, but the semester is closed (its nilai days may still run)
  await db.insert(enrollments).values({ studentProfileId: d2.id, offeringId: o.id, source: 'kelas' })
  await refused(await cancel(d2.id), 409, 'CONTINUE_IN_USE')
  expect(await db.select().from(enrollments).where(eq(enrollments.studentProfileId, d2.id))).toHaveLength(1)
})

test('a nilai saved while the cancel runs is seen, not deleted (audit 2026-12-08)', async () => {
  const term = await makeTerm({ isActive: true })
  const kelasD2 = await makeCohort({ level: 'd2', intakeYear: 2027 })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelasD2.id, courseId: (await makeCourse('MK201')).id, semester: 1 }).returning())
  const s = await d1({ status: 'lulus', statusSince: '2026-10-01' })
  const d2 = await (await lanjut(s.profileId)).json()
  const row = firstRow(await db.insert(enrollments).values({ studentProfileId: d2.id, offeringId: o.id, source: 'kelas' }).returning())
  // The save holds the row until the cancel waits on it, then commits its nilai
  let res!: Promise<Response>
  await db.transaction(async (tx) => {
    await tx.update(enrollments).set({ scoreUjian: '80' }).where(eq(enrollments.id, row.id))
    res = cancel(d2.id)
    while (!(await db.execute(sql`select 1 from pg_locks where not granted`)).length) await new Promise((r) => setTimeout(r, 10))
  })
  await refused(await res, 409, 'CONTINUE_IN_USE')
  expect(defined((await db.select().from(enrollments).where(eq(enrollments.id, row.id)))[0]).scoreUjian).toBe('80.00')
})

test('cancel refused on a first entry, an older entry and an unknown id', async () => {
  const s = await d1()
  await refused(await cancel(s.profileId), 409, 'NOT_CONTINUED')
  const d2 = await (await lanjut(s.profileId)).json()
  const d3 = await (await lanjut(d2.id, { level: 'd3' })).json()
  await refused(await cancel(d2.id), 409, 'NOT_CONTINUED')
  await refused(await cancel(crypto.randomUUID()), 404, 'STUDENT_NOT_FOUND')
  expect((await cancel(d3.id)).status).toBe(200)
  for (const role of ['pimpinan', 'admin_sistem', 'dosen'] as const) {
    expect((await call(app, 'POST', `/api/students/${d2.id}/cancel-continue`, { cookie: await cookieFor(app, role) })).status).toBe(403)
  }
})

test('cancel leaves the payment account alone', async () => {
  const s = await d1({ totalFee: 1000, outstandingBalance: 400 })
  const d2 = await (await lanjut(s.profileId)).json()
  await db.update(students).set({ totalFee: 3000 }).where(eq(students.id, s.studentId))
  const res = await cancel(d2.id)
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ totalFee: 3000, paidAmount: 600 })
})

test('Lanjut program keeps the gelombang unless another is picked', async () => {
  const kept = await d1({ intakeWave: 'non_reguler' })
  expect((await (await lanjut(kept.profileId)).json()).intakeWave).toBe('non_reguler')
  const picked = await makeStudent({ nim: '25FBS1002', jurusan: 'FBS', level: 'd1', intakeYear: 2025, intakeWave: 'non_reguler' })
  expect((await (await lanjut(picked.profileId, { intakeWave: 'reguler' })).json()).intakeWave).toBe('reguler')
})
