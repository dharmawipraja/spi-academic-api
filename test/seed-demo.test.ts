import { and, eq, getTableColumns, inArray, isNotNull, isNull, like } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { DEMO_EMAIL_DOMAIN, DEMO_ROUND, resetDemo, seedDemo } from '../src/scripts/seed-demo.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { recordAudit } from '../src/modules/audit/service.ts'
import { RULES, checkData } from '../src/db/invariants.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import { classMeetings, classOfferings, enrollments, meetingAttendance, offeringLecturers } from '../src/modules/offerings/schema.ts'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { partners } from '../src/modules/partners/schema.ts'
import { cohortMemberships, currentPeriods, priorCourseGrades, statusPeriods, studentProfiles, students } from '../src/modules/students/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { kelasCode } from '../src/modules/cohorts/service.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { wisudaStatus } from '../src/modules/graduation/words.ts'
import { examAverageSql } from '../src/modules/magang/exam-sql.ts'
import { uploadLaporan } from '../src/modules/magang/laporan.ts'
import { latestMagang, magang, magangPlaces, tugasAkhir } from '../src/modules/magang/schema.ts'
import { call, cookieFor, createUser, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm, ownerDb } from './helpers.ts'
import { SEMESTER_KINDS } from '../src/types.ts'

// Each test seeds the whole demo set (about 4 s on a busy laptop, near vitest's 5 s default), so a slow CI runner gets room
vi.setConfig({ testTimeout: 20_000 })
import { makeRound } from './graduation-helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const NOW = new Date('2026-11-05T00:00:00Z')
// An entry with its current status and Sejak
const P = { ...getTableColumns(studentProfiles), status: currentPeriods.status, statusSince: currentPeriods.since }
// Everything a demo walkthrough shows of a student, so a second run that reshuffled names, dates or kelas would show here
const snapshot = () => db
  .select({
    nim: students.nim, status: currentPeriods.status, since: currentPeriods.since, reason: currentPeriods.reason, level: studentProfiles.level,
    name: users.name, email: users.email, phone: users.phone, gender: students.gender, birthDate: students.birthDate,
    angkatan: studentProfiles.angkatan, intakeYear: studentProfiles.intakeYear, intakeWave: studentProfiles.intakeWave, jurusan: jurusan.code,
  })
  .from(studentProfiles)
  .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
  .innerJoin(students, eq(students.id, studentProfiles.studentId))
  .innerJoin(users, eq(users.id, students.userId))
  .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
  .orderBy(students.nim, studentProfiles.level)

test('the demo set is the same every run and covers every option', { timeout: 30_000 }, async () => {
  const a = await seedDemo(ownerDb, { now: NOW })
  const first = await snapshot()
  const b = await seedDemo(ownerDb, { now: NOW })
  expect(b.created).toBe(a.created)
  expect(await snapshot()).toEqual(first)
  expect(await db.select().from(partners)).toHaveLength(10)
  expect(a.created).toBeGreaterThanOrEqual(110)
  expect(first.length).toBeGreaterThan(a.created) // the upgraders have more than one entry

  const rows = await db
    .select({ p: P, s: students, email: users.email, code: jurusan.code })
    .from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
  const seen = (f: (r: (typeof rows)[number]) => string | number) => new Set(rows.map(f))
  expect(seen((r) => r.p.status)).toEqual(new Set(['in_house', 'training', 'cuti', 'keluar', 'lulus', 'naik_program']))
  expect(seen((r) => r.p.level)).toEqual(new Set(['d1', 'd2', 'd3']))
  expect(seen((r) => r.code)).toEqual(new Set(['FBP', 'FBS', 'HK']))
  expect(seen((r) => r.s.gender)).toEqual(new Set(['l', 'p']))
  expect(seen((r) => r.p.intakeYear)).toEqual(new Set([2022, 2023, 2024, 2025, 2026]))
  expect(rows.some((r) => (r.s.outstandingBalance ?? 0) > 0)).toBe(true)
  expect(rows.some((r) => r.s.outstandingBalance === 0)).toBe(true)
  expect(rows.every(({ s }) => s.totalFee !== null && s.paidAmount !== null && s.totalFee > 0 && s.paidAmount <= s.totalFee && s.outstandingBalance === s.totalFee - s.paidAmount)).toBe(true)
  // A later angkatan pays more, and some students have a discount: a program and angkatan with more than one total
  const fees = (level: string, year: number) => rows.filter((r) => r.p.level === level && r.p.intakeYear === year).map((r) => r.s.totalFee ?? 0)
  expect(Math.max(...fees('d1', 2026))).toBeGreaterThan(Math.max(...fees('d1', 2022)))
  const groups = new Set(rows.map((r) => `${r.p.level} ${r.p.intakeYear}`))
  expect(new Set(rows.map((r) => `${r.p.level} ${r.p.intakeYear} ${r.s.totalFee}`)).size).toBeGreaterThan(groups.size)
  expect(rows.every((r) => r.email!.endsWith(`@${DEMO_EMAIL_DOMAIN}`))).toBe(true)
  expect(rows.every((r) => r.email === `${r.s.nim.toLowerCase()}@demo.local`)).toBe(true)
  // SPI's NIM: number from 1001, angkatan, the month its intake began, intake year; and birth data for every student
  expect(rows.filter((r) => !r.p.previousProfileId).every((r) => r.s.nim === `${r.s.nim.slice(0, 4)}.${String(r.p.intakeYear).slice(2)}.${r.p.intakeWave === 'reguler' ? '09' : '02'}.${r.p.intakeYear}` && Number(r.s.nim.slice(0, 4)) >= 1001)).toBe(true)
  expect(rows.every((r) => r.s.birthPlace && r.s.birthDate && r.s.birthDate < `${r.p.intakeYear - 16}`)).toBe(true)
  // Alamat is optional, so the demo shows both: some students have one, some don't
  expect(rows.some((r) => r.s.address) && rows.some((r) => !r.s.address)).toBe(true)
  // One D3 student, still studying, has one nilai sebelum sistem
  const prior = await db.select({ level: studentProfiles.level, status: currentPeriods.status }).from(priorCourseGrades)
    .innerJoin(studentProfiles, eq(studentProfiles.id, priorCourseGrades.studentProfileId)).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
  expect(prior).toEqual([{ level: 'd3', status: 'in_house' }])
})

test('every demo student has a Kelas of their program, an Angkatan and a No HP, in kelas A, B and C of every program and year', { timeout: 30_000 }, async () => {
  await seedDemo(ownerDb, { now: NOW })
  const rows = await db.select({ p: P, phone: users.phone, kelas: cohorts, jurusanCode: jurusan.code })
    .from(studentProfiles).innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId)).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
    .leftJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt)))
    .leftJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
  // A Naik program entry has left its kelas for the next program's, and a Lulus one has left it (SPI, 2026-11-27)
  for (const r of rows.filter((r) => r.p.status !== 'naik_program' && r.p.status !== 'lulus')) {
    expect(r.kelas, r.p.id).toMatchObject({ jurusanId: r.p.jurusanId, intakeYear: r.p.intakeYear })
    // A kelas has no program of its own any more; the demo's code names the one it was made for (FBS2-26A)
    expect(r.kelas!.label, r.p.id).toMatch(new RegExp(`^${kelasCode({ jurusanCode: r.jurusanCode, level: r.p.level, intakeYear: r.p.intakeYear, intakeWave: r.p.intakeWave, letter: '' })}[A-Z]$`))
  }
  expect(rows.filter((r) => r.p.status === 'naik_program' || r.p.status === 'lulus').every((r) => r.kelas === null)).toBe(true)
  expect(rows.every((r) => r.p.angkatan === r.p.intakeYear - 2000 && /^0812\d{8}$/.test(r.phone ?? ''))).toBe(true)
  expect(new Set(rows.map((r) => r.kelas?.label.slice(-1)).filter(Boolean))).toEqual(new Set(['A', 'B', 'C']))
  const all = await db.select().from(cohorts)
  // jurusan × program × (Reguler 2022-2026 × A, B, C + Non-reguler 2022-2025, whose 2026 intake starts in February, × A)
  expect(all).toHaveLength(3 * 3 * (5 * 3 + 4))
  // The program from the kelas code (FBS3-26A is D3), not a kelas level column, which is gone (SAK-78)
  const levelOf = (k: { label: string }) => `d${/^[A-Z]+(\d)-/.exec(k.label)![1]}`
  const reguler = all.filter((k) => k.intakeWave === 'reguler')
  expect(reguler.find((k) => k.intakeYear === 2026 && levelOf(k) === 'd3')!.currentSemester).toBe(1)
  expect(reguler.find((k) => k.intakeYear === 2025 && levelOf(k) === 'd3')!.currentSemester).toBe(3)
  expect(reguler.find((k) => k.intakeYear === 2022 && levelOf(k) === 'd1')!.currentSemester).toBe(2)
  expect(all.find((k) => k.intakeWave === 'non_reguler' && k.intakeYear === 2025 && levelOf(k) === 'd3')!.currentSemester).toBe(2)
})

test('the demo set includes upgraders', async () => {
  const { created } = await seedDemo(ownerDb, { now: NOW })
  const rows = await db.select({ p: P, nim: students.nim }).from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).innerJoin(students, eq(students.id, studentProfiles.studentId))
  const byId = new Map(rows.map((r) => [r.p.id, r]))
  const next = (id: string) => rows.find((r) => r.p.previousProfileId === id)
  const later = rows.filter((r) => r.p.previousProfileId)
  expect(rows.length).toBe(created + later.length)
  // One student per upgrader: the NIM stays the same across their entries
  expect(later.every((r) => r.nim === byId.get(r.p.previousProfileId!)!.nim)).toBe(true)
  const naik = rows.filter((r) => r.p.status === 'naik_program' && r.p.level === 'd1')
  expect(naik.some((r) => next(r.p.id)?.p.level === 'd2' && next(r.p.id)?.p.status === 'in_house')).toBe(true)
  const graduate = rows.find((r) => r.p.status === 'lulus' && r.p.level === 'd1' && next(r.p.id))!
  expect(next(graduate.p.id)!.p.status).toBe('in_house')
  expect(await db.select().from(wisudaRecords).where(eq(wisudaRecords.studentProfileId, graduate.p.id))).toHaveLength(1)
  // The new entries' intake year comes from the seed's date
  expect(later.every((r) => r.p.intakeYear === 2026)).toBe(true)
  expect(rows.some((r) => r.p.level === 'd1' && next(r.p.id)?.p.level === 'd2' && next(next(r.p.id)!.p.id)?.p.level === 'd3')).toBe(true)
  // One skipped D2: a Naik program D1 whose next entry is D3
  expect(naik.some((r) => next(r.p.id)?.p.level === 'd3' && next(r.p.id)?.p.status === 'in_house')).toBe(true)
  // A second run and a reset leave nothing of them behind
  expect(await resetDemo(ownerDb)).toEqual({ removed: created })
  expect(await db.select().from(studentProfiles)).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.entityType, 'student'))).toEqual([])
})

test('refuses next to real students and in production', async () => {
  await makeStudent({ jurusan: 'FBS', level: 'd1', nim: '26FBS9001' })
  await expect(seedDemo(ownerDb, { now: NOW })).rejects.toThrow('Database sudah berisi mahasiswa asli; seed:demo dibatalkan')
  await expect(seedDemo(ownerDb, { nodeEnv: 'production', now: NOW })).rejects.toThrow('seed:demo tidak boleh dijalankan di production')
  expect(await db.select().from(studentProfiles)).toHaveLength(1)
})

test('reset removes only demo students, class enrollments included', async () => {
  const { created } = await seedDemo(ownerDb, { now: NOW })
  const demo = firstRow(await db.select({ id: studentProfiles.id }).from(studentProfiles).limit(1))
  const cohort = await makeCohort({ label: 'Z' }) // the demo has A, B and C
  const offering = firstRow(await db
    .insert(classOfferings)
    .values({ termId: (await makeTerm()).id, cohortId: cohort.id, courseId: (await makeCourse('X1')).id, semester: 1 })
    .returning({ id: classOfferings.id }))
  await db.insert(enrollments).values({ studentProfileId: demo.id, offeringId: offering.id })
  // A demo student given absensi (staff practising on the demo set) doesn't stop the reset
  const meeting = firstRow(await db.insert(classMeetings).values({ offeringId: offering.id, originalDate: '2027-08-02', originalStartsAt: '08:00', date: '2027-08-02', startsAt: '08:00', endsAt: '10:00' }).returning({ id: classMeetings.id }))
  await db.insert(meetingAttendance).values({ meetingId: meeting.id, studentProfileId: demo.id, status: 'hadir' })
  const demoDosen = firstRow(await db.select({ id: users.id }).from(users).where(like(users.email, 'dosen%@demo.local')).limit(1))
  await db.insert(offeringLecturers).values({ offeringId: offering.id, userId: demoDosen.id })
  const real = await makeStudent({ jurusan: 'FBS', level: 'd1', nim: '26FBS9001' })
  const realDosen = await makeDosen()
  await db.insert(partners).values({ name: 'Mitra Asli', type: 'hotel', startDate: '2026-01-01', endDate: '2027-01-01' })
  // Real people's history stays
  await recordAudit({ actorId: null, action: 'student.updated', entityType: 'student', entityId: real.profileId, after: { name: 'Asli' }, ip: null })
  await recordAudit({ actorId: null, action: 'user.updated', entityType: 'user', entityId: realDosen.id, after: { name: 'Asli' }, ip: null })

  expect(await resetDemo(ownerDb)).toEqual({ removed: created })
  expect((await db.select({ entityId: auditLogs.entityId }).from(auditLogs).where(inArray(auditLogs.entityId, [real.profileId, realDosen.id]))).map((r) => r.entityId).sort()).toEqual([real.profileId, realDosen.id].sort())
  expect((await db.select().from(partners)).map((p) => p.name)).toEqual(['Mitra Asli'])
  expect(await db.select({ id: studentProfiles.id }).from(studentProfiles)).toEqual([{ id: real.profileId }])
  expect(await db.select().from(enrollments)).toHaveLength(0)
  expect(await db.select().from(meetingAttendance)).toHaveLength(0)
  expect(await db.select().from(classOfferings)).toHaveLength(1)
  expect(await db.select().from(users).where(like(users.email, '%@demo.local'))).toHaveLength(0)
  expect(await db.select().from(offeringLecturers)).toHaveLength(0)
  expect(await db.select({ id: users.id }).from(users).where(eq(users.id, realDosen.id))).toHaveLength(1)
  expect(await db.select().from(auditLogs).where(inArray(auditLogs.action, ['user.created']))).toHaveLength(0)
})

test('reset in production leaves partners alone, even one named like a demo partner', async () => {
  await db.insert(partners).values({ name: 'Jimbaran Bay Hotel', type: 'hotel', startDate: '2026-01-01', endDate: '2027-01-01' })
  await resetDemo(ownerDb, { nodeEnv: 'production' })
  expect(await db.select().from(partners)).toHaveLength(1)
  await resetDemo(ownerDb)
  expect(await db.select().from(partners)).toHaveLength(0)
})

// Another date, in Genap: Non-reguler 2025 has just started, and every magang still begins by today
test('seeds on another date too', async () => {
  const { created } = await seedDemo(ownerDb, { now: new Date('2026-03-01T00:00:00Z') })
  expect(created).toBeGreaterThanOrEqual(110)
})

// D1's second semester is its magang, so from August until the September intake hardly any D1 student is In house
test('seeds in August too: Lulus D1 students stand in where too few are In house for the ones who continue', async () => {
  await seedDemo(ownerDb, { now: new Date('2026-08-20T00:00:00Z') })
  expect(await db.select().from(studentProfiles).where(isNotNull(studentProfiles.previousProfileId))).toHaveLength(5)
})

test('the intakes and the MoU terms move along with the years, so a later year still has students of every status', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-11-10T02:00:00Z') })
  try {
    await seedDemo(ownerDb)
    const first = await db.selectDistinct({ year: studentProfiles.intakeYear }).from(studentProfiles).where(isNull(studentProfiles.previousProfileId)).orderBy(studentProfiles.intakeYear)
    expect(first.map((r) => r.year)).toEqual([2026, 2027, 2028, 2029, 2030])
    expect(new Set((await db.select({ status: currentPeriods.status }).from(currentPeriods)).map((r) => r.status))).toEqual(new Set(['in_house', 'training', 'cuti', 'keluar', 'lulus', 'naik_program']))
    expect((await db.select().from(partners)).filter((p) => p.endDate < '2030-11-10')).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

test('every Training student gets a demo dosen as pembimbing and a Tempat magang', async () => {
  await seedDemo(ownerDb, { now: NOW })
  const rows = await db.select({ status: currentPeriods.status, level: studentProfiles.level, laporan: latestMagang.laporanReceivedOn, ojtPartnerId: latestMagang.partnerId, supervisorId: latestMagang.supervisorId }).from(studentProfiles)
    .innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id))
  const training = rows.filter((r) => r.status === 'training')
  expect(training.length).toBeGreaterThan(0)
  expect(training.every((r) => r.ojtPartnerId && r.supervisorId)).toBe(true)
  // The Tempat magang is one of the demo partners, which are hotels and restaurants with an MoU term
  const mitra = await db.select().from(partners)
  expect(new Set(mitra.map((p) => p.type))).toEqual(new Set(['hotel', 'restaurant']))
  expect(mitra.every((p) => p.endDate > p.startDate && p.mouDriveId === null)).toBe(true)
  expect(training.every((r) => mitra.some((p) => p.id === r.ojtPartnerId))).toBe(true)
  // Only a Lulus student, or a D3 studying on after it, keeps one besides: the magang the laporan ended
  expect(rows.filter((r) => r.status !== 'training' && r.status !== 'lulus' && !r.laporan).every((r) => r.ojtPartnerId === null && r.supervisorId === null)).toBe(true)
  expect(rows.filter((r) => r.laporan && r.status === 'in_house').every((r) => r.level === 'd3')).toBe(true)
  const dosen = await db.select({ id: users.id, email: users.email }).from(users).innerJoin(userRoles, and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen')))
  expect(dosen.length).toBeGreaterThan(1)
  expect(dosen.every((d) => /^dosen\d{2}@demo\.local$/.test(d.email!))).toBe(true)
  const supervisors = new Set(training.map((r) => r.supervisorId))
  expect(supervisors.size).toBeGreaterThan(1)
  expect([...supervisors].every((id) => dosen.some((d) => d.id === id))).toBe(true)
  // Each through an ongoing magang: the demo set keeps every magang rule, a new one included
  const magangRules = RULES.filter((r) => r.name.includes('magang'))
  expect(magangRules.length).toBeGreaterThan(0)
  expect((await checkData(ownerDb, magangRules)).map((r) => [r.name, r.status])).toEqual(magangRules.map((r) => [r.name, 'pass']))
})

test('reset also clears the wisuda records of demo students', async () => {
  const { created } = await seedDemo(db)
  // A laporan is only taken from a Training student whose biaya kuliah is lunas
  const demo = firstRow(await db.select({ id: studentProfiles.id, studentId: students.id, totalFee: students.totalFee }).from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).innerJoin(students, eq(students.id, studentProfiles.studentId)).where(eq(currentPeriods.status, 'training')).limit(1))
  await db.update(students).set({ paidAmount: demo.totalFee }).where(eq(students.id, demo.studentId))
  const staff = await createUser({ roles: ['staf_akademik'] })
  const round = await makeRound({ registrationClosesOn: '2099-03-31' })
  await uploadLaporan({ studentProfileId: demo.id, file: new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'laporan.pdf') }, { id: staff.id, ip: null })
  // A wisuda action's audit row names the record
  const record = firstRow(await db.select({ id: wisudaRecords.id }).from(wisudaRecords))
  const app = createApp()
  expect((await call(app, 'POST', '/api/graduation-candidates/actions', { cookie: await cookieFor(app), json: { action: 'tidak_ikut', ids: [record.id], reason: 'Kerja di luar daerah' } })).status).toBe(200)
  expect(await resetDemo(ownerDb)).toEqual({ removed: created })
  expect(await db.select().from(wisudaRecords)).toEqual([])
  expect(await db.select().from(wisudaEntries)).toEqual([])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.entityType, 'wisuda_record'))).toEqual([])
  // The test's own round is a real one and stays; only the demo round goes
  expect((await db.select().from(graduationRounds)).map((r) => r.id)).toEqual([round.id])
})

test('finished demo students are Lulus with a wisuda record and a Status alumni', async () => {
  await seedDemo(ownerDb, { now: NOW })
  const rows = await db.select({ p: P, c: { word: wisudaStatus.word } }).from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id)).leftJoin(wisudaStatus, eq(wisudaStatus.studentProfileId, studentProfiles.id))
  expect(new Set(rows.map((r) => r.p.status))).toEqual(new Set(['in_house', 'training', 'cuti', 'keluar', 'lulus', 'naik_program']))
  const lulus = rows.filter((r) => r.p.status === 'lulus')
  expect(new Set(lulus.map((r) => r.p.alumniStatus))).toEqual(new Set(['alumni', 'landbase', 'on_board']))
  expect(lulus.every((r) => r.c?.word === 'sudah_diwisuda' && r.p.statusSince && r.p.alumniSince)).toBe(true)
  expect(lulus.every((r) => (r.p.alumniStatus === 'alumni') === (r.p.workplace === null))).toBe(true)
  expect(rows.filter((r) => r.p.status !== 'lulus').every((r) => r.c === null && r.p.alumniStatus === null)).toBe(true)
  const round = firstRow(await db.select().from(graduationRounds))
  expect(round).toMatchObject({ name: DEMO_ROUND })
  expect(round.closedAt).not.toBeNull()
  expect(await db.select().from(wisudaEntries).where(eq(wisudaEntries.outcome, 'hadir'))).toHaveLength(lulus.length)
})

test('seed-demo leaves every rule passing, and each Lulus student\'s Lulus period was begun by the end of their kembali magang', async () => {
  await seedDemo(ownerDb, { now: NOW })
  // Every rule passes; only one that needs an active semester may be skipped
  expect((await checkData(ownerDb)).filter((r) => r.status !== 'pass').map((r) => [r.name, r.status])).toEqual(
    RULES.filter((r) => r.needsActiveTerm).map((r) => [r.name, 'skipped']))
  const lulus = await db.select({ id: studentProfiles.id, level: studentProfiles.level, since: statusPeriods.startedOn, ended: statusPeriods.magangId }).from(studentProfiles)
    .innerJoin(statusPeriods, and(eq(statusPeriods.studentProfileId, studentProfiles.id), eq(statusPeriods.current, true)))
    .innerJoin(wisudaRecords, eq(wisudaRecords.studentProfileId, studentProfiles.id)).where(eq(statusPeriods.status, 'lulus'))
  expect(lulus.length).toBeGreaterThan(0)
  const ended = await db.select().from(magang).where(eq(magang.endedAs, 'kembali'))
  expect(lulus.filter((l) => l.level !== 'd3').every((l) => ended.some((m) => m.id === l.ended && m.studentProfileId === l.id && m.endedOn === l.since))).toBe(true)
  // A D3 is Lulus on its tugas akhir's day, a year after the laporan ended its magang (SPI, 2026-12-01)
  const d3 = lulus.filter((l) => l.level === 'd3')
  expect(d3.length).toBeGreaterThan(0)
  const ta = await db.select().from(tugasAkhir)
  expect(d3.every((l) => ta.some((t) => t.studentProfileId === l.id && t.receivedOn === l.since) && ended.some((m) => m.studentProfileId === l.id && m.endedOn! < l.since!))).toBe(true)
  // Mulai is always known: the services that made the magang ask for it
  expect((await db.select().from(magangPlaces)).every((p) => p.startedOn !== null)).toBe(true)
})

test('every demo entry\'s first status period has a day, and none is marked as made by the import', async () => {
  await seedDemo(ownerDb, { now: NOW })
  const first = await db.select({ startedOn: statusPeriods.startedOn, fromImport: studentProfiles.fromImport }).from(statusPeriods)
    .innerJoin(studentProfiles, eq(studentProfiles.id, statusPeriods.studentProfileId)).where(eq(statusPeriods.seq, 1))
  expect(first.length).toBeGreaterThan(100)
  expect(first.every((p) => p.startedOn !== null && !p.fromImport)).toBe(true)
}, 30_000)

test('a demo student is on magang only in a magang semester, and a D3 past it is In house with its laporan and a passed nilai ujian laporan magang (SPI, 2026-12-01)', async () => {
  await seedDemo(ownerDb, { now: NOW })
  const rows = await db.select({ level: studentProfiles.level, status: currentPeriods.status, semester: cohorts.currentSemester, laporan: latestMagang.laporanReceivedOn, ujianAverage: examAverageSql('ujian_laporan', magang.id) })
    .from(studentProfiles).innerJoin(currentPeriods, eq(currentPeriods.studentProfileId, studentProfiles.id))
    .innerJoin(cohortMemberships, and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt)))
    .innerJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, studentProfiles.id)).leftJoin(magang, eq(magang.id, latestMagang.magangId))
  const kind = (r: (typeof rows)[number]) => SEMESTER_KINDS[r.level][r.semester - 1]
  const training = rows.filter((r) => r.status === 'training')
  expect(training.length).toBeGreaterThan(0)
  expect(training.filter((r) => kind(r) !== 'magang')).toEqual([])
  const past = rows.filter((r) => r.level === 'd3' && r.semester >= 5)
  expect(new Set(past.map((r) => r.semester))).toEqual(new Set([5, 6]))
  expect(past.filter((r) => r.status !== 'in_house' || !r.laporan || !(Number(r.ujianAverage) > 0))).toEqual([])
})

test('a Non-reguler intake starts the February after its tahun masuk, in its own kelas', async () => {
  await seedDemo(ownerDb, { now: NOW })
  const rows = await db.select({ wave: studentProfiles.intakeWave, year: studentProfiles.intakeYear, kelasWave: cohorts.intakeWave, since: statusPeriods.startedOn })
    .from(studentProfiles).innerJoin(cohortMemberships, eq(cohortMemberships.studentProfileId, studentProfiles.id)).innerJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))
    .innerJoin(statusPeriods, and(eq(statusPeriods.studentProfileId, studentProfiles.id), eq(statusPeriods.seq, 1)))
  const nr = rows.filter((r) => r.wave === 'non_reguler')
  expect(new Set(nr.map((r) => r.year))).toEqual(new Set([2022, 2023, 2024, 2025]))
  expect(nr.every((r) => r.kelasWave === 'non_reguler' && r.since === `${r.year + 1}-02-01`)).toBe(true)
  expect(rows.filter((r) => r.wave === 'reguler').every((r) => r.kelasWave === 'reguler' && (r.since ?? '') <= '2026-11-05' && (r.since ?? '').startsWith(`${r.year}-09`) || r.year === 2026)).toBe(true)
})

// DEMO_STUDENT_PASSWORD in .env: every demo student keeps one known password across reseeds, already changed, so it
// never expires after 7 days; demo dosen keep a temporary one. Without it, students get a temporary one too.
// About 4.5 s alone, but it went past 30 s twice with four test files running side by side (2026-12-15)
test('a demo student password is kept across a reseed and signs a student in without asking to change it', { timeout: 60_000 }, async () => {
  const { login } = await import('../src/modules/auth/service.ts')
  const demoUsers = (role: 'mahasiswa' | 'dosen') => db
    .select({ id: users.id, must: users.mustChangePassword, hash: users.passwordHash })
    .from(users).innerJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(like(users.email, `%@${DEMO_EMAIL_DOMAIN}`), eq(userRoles.role, role)))
  const meta = { ip: null, userAgent: null }

  await seedDemo(ownerDb, { now: NOW, studentPassword: 'Demo-Mahasiswa-1' })
  await seedDemo(ownerDb, { now: NOW, studentPassword: 'Demo-Mahasiswa-1' })
  const studentRows = await demoUsers('mahasiswa')
  expect(studentRows.length).toBeGreaterThan(100)
  expect(studentRows.every((u) => !u.must)).toBe(true)
  expect(new Set(studentRows.map((u) => u.hash)).size).toBe(1)
  expect((await demoUsers('dosen')).every((u) => u.must)).toBe(true)
  const { nim } = firstRow(await db.select({ nim: students.nim }).from(students).innerJoin(users, eq(users.id, students.userId)).where(like(users.email, `%@${DEMO_EMAIL_DOMAIN}`)).limit(1))
  const signedIn = await login({ identifier: nim, password: 'Demo-Mahasiswa-1' }, meta)
  expect(signedIn.user.mustChangePassword).toBe(false)

  await seedDemo(ownerDb, { now: NOW })
  expect((await demoUsers('mahasiswa')).every((u) => u.must)).toBe(true)
})
