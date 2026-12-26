import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { graduationRounds, wisudaEntries, wisudaRecords } from '../src/modules/graduation/schema.ts'
import { classMeetings, classOfferings, enrollments, meetingAttendance, offeringLecturers, offeringSlots } from '../src/modules/offerings/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { call, cookieFor, lanjutBody, makeCohort, makeCourse, makeDosen, makePartner, makeStudent, makeTerm } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

const overview = async () => call(app, 'GET', '/api/overview', { cookie: await cookieFor(app, 'pimpinan') })

test('overview counts studying students by status and program, and each Angkatan by where its students are now', async () => {
  const today = witaDate(new Date())
  await makeStudent({ nim: '26FBS0001', jurusan: 'FBS', level: 'd1', intakeYear: 2026 })
  await makeStudent({ nim: '26FBS0002', jurusan: 'FBS', level: 'd1', intakeYear: 2026, status: 'cuti', statusSince: today })
  await makeStudent({ nim: '25FBS0003', jurusan: 'FBS', level: 'd2', intakeYear: 2025, status: 'keluar', statusSince: today })
  await makeStudent({ nim: '25FBS0004', jurusan: 'FBS', level: 'd2', intakeYear: 2025, status: 'keluar', statusSince: '2024-05-01' })
  await makeStudent({ nim: '24FBS0005', jurusan: 'FBS', level: 'd1', intakeYear: 2024, status: 'lulus', statusSince: '2025-06-01' })
  // Lanjut program: one person on two entries counts once, under the Angkatan they first came in with
  const d1 = await makeStudent({ nim: '25FBS0006', jurusan: 'FBS', level: 'd1', intakeYear: 2025 })
  expect((await call(app, 'POST', `/api/students/${d1.profileId}/continue`, { cookie: await cookieFor(app), json: await lanjutBody({ level: 'd2', intakeYear: 2027 }) })).status).toBe(201)

  const res = await overview()
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.students).toEqual({ inHouse: 2, training: 0, cuti: 1 })
  expect(body.programs.map((p: { jurusan: { code: string }; level: string; inHouse: number; cuti: number }) => [p.jurusan.code, p.level, p.inHouse, p.cuti]))
    .toEqual([['FBS', 'd1', 1, 1], ['FBS', 'd2', 1, 0]])
  expect(body.angkatan).toEqual([
    { angkatan: 26, masuk: 2, studying: 2, lulus: 0, keluar: 0 },
    { angkatan: 25, masuk: 3, studying: 1, lulus: 0, keluar: 2 },
    { angkatan: 24, masuk: 1, studying: 0, lulus: 1, keluar: 0 },
  ])
  // Keluar this WITA year only: the 2024 one is an earlier year's
  expect(body.keluar).toEqual({ year: Number(today.slice(0, 4)), count: 1 })
  expect(body.term).toBeNull()
})

test('overview says how teaching is going in the active semester', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ level: 'd1', intakeYear: 2026 })
  const a = await makeStudent({ nim: '26FBS0101', cohortId: kelas.id })
  const b = await makeStudent({ nim: '26FBS0102', cohortId: kelas.id })
  const offerings = await db.insert(classOfferings).values([
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101')).id, semester: 1 },
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK102')).id, semester: 1 },
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK103')).id, semester: 1, cancelledAt: new Date() },
    // SAK-101: a class nobody is on yet: its nilai is complete, as the staff recap counts it
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK104')).id, semester: 1 },
  ]).returning({ id: classOfferings.id })
  const full = defined(offerings[0], 'MK101')
  const bare = defined(offerings[1], 'MK102')
  const cancelled = defined(offerings[2], 'MK103')
  await db.insert(offeringLecturers).values({ offeringId: full.id, userId: (await makeDosen()).id })
  await db.insert(offeringSlots).values({ offeringId: full.id, day: 1, startsAt: '08:00', endsAt: '10:00' })
  const meeting = (offeringId: string, date: string, cancelledReason?: string) => ({ offeringId, originalDate: date, originalStartsAt: '08:00', date, startsAt: '08:00', endsAt: '10:00', cancelledReason })
  const filled = firstRow(await db.insert(classMeetings).values([
    meeting(full.id, '2026-09-07'),
    meeting(full.id, '2026-09-14'), // held, absensi not filled
    meeting(full.id, '2026-09-21', 'Nyepi'), // cancelled: not held
    meeting(full.id, '2099-01-05'), // still to come
    { ...meeting(full.id, witaDate(new Date())), originalStartsAt: '00:00', startsAt: '00:00', endsAt: '00:30' }, // today's, even one that has started: counted from tomorrow
    meeting(cancelled.id, '2026-09-07'), // a cancelled class doesn't count
    meeting(bare.id, '2026-09-08'), // held, but its one row was added later and lists nobody that day: no absensi to ask for (SAK-101)
  ]).returning({ id: classMeetings.id }))
  await db.insert(meetingAttendance).values([{ meetingId: filled.id, studentProfileId: a.profileId, status: 'hadir' }, { meetingId: filled.id, studentProfileId: b.profileId, status: 'alpa' }])
  // Nilai: the full class has every final (one of them 0, which fails); the bare one has a row with nothing entered
  const scores = (v: string) => ({ scoreKehadiran: v, scoreTugas: v, scoreSikap: v, scorePraktik: v, scoreUjian: v })
  await db.insert(enrollments).values([
    { studentProfileId: a.profileId, offeringId: full.id, ...scores('80') },
    { studentProfileId: b.profileId, offeringId: full.id, ...scores('0') },
    // Added today by hand: listed from today, so not on the bare class's September meeting
    { studentProfileId: a.profileId, offeringId: bare.id, source: 'manual' },
  ])

  const body = await (await overview()).json()
  expect(body.term).toEqual({
    academicYear: 2026, kind: 'ganjil', closed: false,
    classes: 3, withoutDosen: 2, withoutJadwal: 2,
    meetingsHeld: 3, meetingsWithoutAbsensi: 1,
    absensi: { hadir: 1, izin: 0, sakit: 0, alpa: 1 },
    nilai: { classesComplete: 2, rows: 3, rowsScored: 2, rowsFailed: 1 },
  })
})

test('overview says how many are on magang, for how long and where', async () => {
  const dosen = (await makeDosen()).id
  const hotelA = (await makePartner('Hotel A')).id
  const hotelB = (await makePartner('Hotel B')).id
  const today = witaDate(new Date())
  const onMagang = (nim: string, ojtPartnerId: string, statusSince: string) => makeStudent({ nim, jurusan: 'FBS', level: 'd1', status: 'training', ojtPartnerId, supervisorId: dosen, statusSince })
  await onMagang('26FBS0201', hotelA, '2020-01-01') // over 6 months, as the Magang list's lama6 reads it
  await onMagang('26FBS0202', hotelA, today)
  await onMagang('26FBS0203', hotelB, today)

  const body = await (await overview()).json()
  expect(body.magang).toEqual({ running: 3, overSixMonths: 1, partners: [{ name: 'Hotel A', count: 2 }, { name: 'Hotel B', count: 1 }] })
})

test('overview says who finished: Lulus this year, the open wisuda gelombang and what alumni do now', async () => {
  const today = witaDate(new Date())
  const now = await makeStudent({ nim: '24FBS0301', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: today, alumniStatus: 'on_board', alumniSince: today })
  await makeStudent({ nim: '24FBS0302', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2025-06-01', alumniStatus: 'landbase', alumniSince: '2025-07-01' })
  await makeStudent({ nim: '24FBS0303', jurusan: 'FBS', level: 'd1', status: 'lulus', statusSince: '2025-06-01' })
  const round = firstRow(await db.insert(graduationRounds).values({ name: 'Gelombang I 2027', registrationClosesOn: '2027-03-01', paymentInstructions: 'Transfer' }).returning({ id: graduationRounds.id }))
  await db.insert(wisudaRecords).values({ studentProfileId: now.profileId })
  await db.insert(wisudaEntries).values({ roundId: round.id, studentProfileId: now.profileId, joinedAt: new Date() })

  const body = await (await overview()).json()
  expect(body.lulus).toEqual({ year: Number(today.slice(0, 4)), count: 1 })
  // Joined the gelombang but hasn't paid the wisuda fee, so not Terdaftar yet
  expect(body.wisuda).toEqual({ name: 'Gelombang I 2027', ceremonyAt: null, joined: 1, terdaftar: 0 })
  expect(body.alumni).toEqual({ onBoard: 1, landbase: 1, alumni: 0, belumDiisi: 1 })
})

test('only Pimpinan reads the overview', async () => {
  expect((await call(app, 'GET', '/api/overview')).status).toBe(401)
  for (const role of ['staf_akademik', 'admin_sistem', 'dosen', 'mahasiswa'] as const) expect((await call(app, 'GET', '/api/overview', { cookie: await cookieFor(app, role) })).status).toBe(403)
})

// SAK-79: nobody can fill absensi dated after the day of Tutup, so no recap counts such a meeting (meetingHappened)
test('after Tutup semester the overview doesn\'t count the meetings dated after that day', async () => {
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ level: 'd1', intakeYear: 2026 })
  const a = await makeStudent({ nim: '26FBS0101', cohortId: kelas.id })
  const { id: offeringId } = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning({ id: classOfferings.id }))
  await db.insert(enrollments).values({ studentProfileId: a.profileId, offeringId, source: 'generated' })
  const on = (date: string) => ({ offeringId, originalDate: date, originalStartsAt: '08:00', date, startsAt: '08:00', endsAt: '10:00' })
  await db.insert(classMeetings).values([on('2026-09-07'), on('2026-09-14'), on('2026-09-15')])
  expect((await (await overview()).json()).term).toMatchObject({ closed: false, meetingsHeld: 3, meetingsWithoutAbsensi: 3 })
  // 14 September in WITA
  await db.update(terms).set({ closedAt: new Date('2026-09-14T15:00:00Z') }).where(eq(terms.id, term.id))
  expect((await (await overview()).json()).term).toMatchObject({ closed: true, meetingsHeld: 2, meetingsWithoutAbsensi: 2 })
})
