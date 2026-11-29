import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { witaDate } from '../src/lib/time.ts'
import { classMeetings, classOfferings, meetingAttendance, offeringLecturers, offeringSlots } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, lanjutBody, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm } from './helpers.ts'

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
  const [full, bare, cancelled] = await db.insert(classOfferings).values([
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101')).id, semester: 1 },
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK102')).id, semester: 1 },
    { termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK103')).id, semester: 1, cancelledAt: new Date() },
  ]).returning({ id: classOfferings.id })
  await db.insert(offeringLecturers).values({ offeringId: full.id, userId: (await makeDosen()).id })
  await db.insert(offeringSlots).values({ offeringId: full.id, day: 1, startsAt: '08:00', endsAt: '10:00' })
  const meeting = (offeringId: string, date: string, cancelledReason?: string) => ({ offeringId, originalDate: date, originalStartsAt: '08:00', date, startsAt: '08:00', endsAt: '10:00', cancelledReason })
  const [filled] = await db.insert(classMeetings).values([
    meeting(full.id, '2020-01-06'),
    meeting(full.id, '2020-01-13'), // held, absensi not filled
    meeting(full.id, '2020-01-20', 'Nyepi'), // cancelled: not held
    meeting(full.id, '2099-01-05'), // still to come
    meeting(cancelled.id, '2020-01-06'), // a cancelled class doesn't count
  ]).returning({ id: classMeetings.id })
  await db.insert(meetingAttendance).values([{ meetingId: filled.id, studentProfileId: a.profileId, status: 'hadir' }, { meetingId: filled.id, studentProfileId: b.profileId, status: 'alpa' }])
  void bare

  const body = await (await overview()).json()
  expect(body.term).toEqual({
    academicYear: 2026, kind: 'ganjil', closed: false,
    classes: 2, withoutDosen: 1, withoutJadwal: 1,
    meetingsHeld: 2, meetingsWithoutAbsensi: 1,
    absensi: { hadir: 1, izin: 0, sakit: 0, alpa: 1 },
  })
})

test('only Pimpinan reads the overview', async () => {
  expect((await call(app, 'GET', '/api/overview')).status).toBe(401)
  for (const role of ['staf_akademik', 'admin_sistem', 'dosen', 'mahasiswa'] as const) expect((await call(app, 'GET', '/api/overview', { cookie: await cookieFor(app, role) })).status).toBe(403)
})
