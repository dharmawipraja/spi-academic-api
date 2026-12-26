import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classMeetings, classOfferings, enrollments, meetingLecturers } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, loginAs, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm, ownerDb, statusAndCode } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

const app = createApp()

// Absensi: one row per filled student per meeting

test('a meeting with absensi can\'t be deleted, and materi and catatan are at most 1000 characters, metode 200', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101', 3)).id, semester: 1 }).returning())
  const m = firstRow([...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${o.id}, '2027-09-06', '08:00', '2027-09-06', '08:00', '10:00') returning id`))] as { id: string }[])
  const s = await makeStudent({ cohortId: kelas.id, nim: '27FBS1001' })
  await ownerDb.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${s.profileId}, 'hadir')`)
  await expect(ownerDb.execute(sql`delete from class_meetings where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'meeting_attendance_meeting_id_class_meetings_id_fk' } })
  await expect(ownerDb.execute(sql`update class_meetings set materi = ${'x'.repeat(1001)} where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_materi_length' } })
  await expect(ownerDb.execute(sql`update class_meetings set metode = ${'x'.repeat(201)} where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_metode_length' } })
  await expect(ownerDb.execute(sql`update class_meetings set catatan = ${'x'.repeat(1001)} where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_catatan_length' } })
})

// A ganjil 2026 term runs 2026-08-01 to 2027-01-31. The clock (Date only; timers and the database keep theirs) is held
// at Saturday 2026-11-21 WITA, so its Mondays up to 2026-11-16 are held and later ones are not, whenever this runs.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-21T12:00:00+08:00') })
})
afterAll(() => {
  vi.useRealTimers()
})
const HELD = '2026-10-05'
const FUTURE = '2027-01-25'

async function setup() {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning())
  const sari = await makeDosen({ name: 'Bu Sari' })
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie: staf, json: { userIds: [sari.id] } })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })).status).toBe(200)
  const enrol = async (name: string, nim: string, opts: { source?: 'generated' | 'kelas' | 'manual'; createdAt?: string; leftAt?: string } = {}) => {
    const s = await makeStudent({ cohortId: kelas.id, nim, name })
    await db.insert(enrollments).values({
      studentProfileId: s.profileId, offeringId: o.id, termId: term.id, courseId: mk.id, source: opts.source ?? 'generated',
      ...(opts.createdAt ? { createdAt: new Date(`${opts.createdAt}T09:00:00+08:00`) } : {}),
      ...(opts.leftAt ? { leftAt: new Date(`${opts.leftAt}T09:00:00+08:00`), leftReason: 'status' as const } : {}),
    })
    return s
  }
  const meetingOn = async (date: string) => firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, date))), `meeting on ${date}`)
  return { staf, term, kelas, mk, o, sari, enrol, meetingOn }
}
type Row = { studentProfileId: string; name: string; status: string | null }
const read = async (cookie: string, id: string) => call(app, 'GET', `/api/class-meetings/${id}/attendance`, { cookie })
// What a dosen writes with the statuses: both are required (owner, 2026-12-26)
const NOTES = { materi: 'Mise en place', metode: 'Demonstrasi dan praktik' }
const save = (cookie: string, id: string, json: object) => call(app, 'PUT', `/api/class-meetings/${id}/attendance`, { cookie, json })

test('Staf Akademik fills a held meeting: statuses, materi, metode, audit', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const budi = await enrol('Budi', '26FBS1002')
  const m = await meetingOn(HELD)
  const before = await (await read(staf, m.id)).json()
  expect(before).toMatchObject({ editable: true, readOnlyReason: null, meeting: { id: m.id, date: HELD, materi: null, metode: null } })
  expect(before.students.map((r: Row) => [r.name, r.status])).toEqual([['Ayu', null], ['Budi', null]])
  const res = await save(staf, m.id, { materi: ' Service sequence ', metode: ' Ceramah ', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'sakit' }] })
  expect(res.status).toBe(200)
  const after = await res.json()
  expect(after.meeting).toMatchObject({ materi: 'Service sequence', metode: 'Ceramah' })
  expect(after.students.map((r: Row) => r.status)).toEqual(['hadir', 'sakit'])
  const log = firstRow([...(await ownerDb.execute(sql`select after from audit_logs where action = 'class_meeting.attendance_saved'`))] as { after: { students: unknown[]; materi: unknown; metode: unknown } }[])
  expect(log.after.students).toHaveLength(2)
  expect([log.after.materi, log.after.metode]).toEqual([{ before: null, after: 'Service sequence' }, { before: null, after: 'Ceramah' }])
  // Saving the same again writes no audit row
  await save(staf, m.id, { materi: 'Service sequence', metode: 'Ceramah', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  expect([...(await ownerDb.execute(sql`select 1 from audit_logs where action = 'class_meeting.attendance_saved'`))]).toHaveLength(1)
})

test('a dosen fills only meetings where they are one of the dosen; others are 404', async () => {
  const { staf, sari, enrol, meetingOn, kelas, term } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  const sariCookie = await loginAs(app, sari)
  expect((await save(sariCookie, m.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })).status).toBe(200)
  // Another dosen's mata kuliah
  const andi = await makeDosen({ name: 'Pak Andi' })
  const andiCookie = await loginAs(app, andi)
  expect(await statusAndCode(await read(andiCookie, m.id))).toEqual([404, 'MEETING_NOT_FOUND'])
  // Sari's own mata kuliah's meeting given to a dosen pengganti: Andi fills it, Sari can't
  const other = await meetingOn('2026-10-12')
  await db.delete(meetingLecturers).where(eq(meetingLecturers.meetingId, other.id))
  await db.insert(meetingLecturers).values({ meetingId: other.id, userId: andi.id })
  expect((await read(andiCookie, other.id)).status).toBe(200)
  expect(await statusAndCode(await save(sariCookie, other.id, { ...NOTES, statuses: [] }))).toEqual([404, 'MEETING_NOT_FOUND'])
  void staf; void kelas; void term
})

test('a future, cancelled, closed-semester or cancelled-mata-kuliah meeting can\'t be filled', async () => {
  const { staf, o, term, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const one = [{ studentProfileId: ayu.profileId, status: 'hadir' }]
  const future = await meetingOn(FUTURE)
  expect(await (await read(staf, future.id)).json()).toMatchObject({ editable: false, readOnlyReason: expect.any(String) })
  expect(await statusAndCode(await save(staf, future.id, { ...NOTES, statuses: one }))).toEqual([409, 'MEETING_NOT_HELD'])
  const held = await meetingOn(HELD)
  await call(app, 'POST', `/api/class-meetings/${held.id}/cancel`, { cookie: staf, json: { reason: 'Nyepi' } })
  expect(await statusAndCode(await save(staf, held.id, { ...NOTES, statuses: one }))).toEqual([409, 'MEETING_CANCELLED'])
  const other = await meetingOn('2026-10-12')
  await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie: staf })
  expect(await statusAndCode(await save(staf, other.id, { ...NOTES, statuses: one }))).toEqual([409, 'CLASS_CANCELLED'])
  await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie: staf })
  await ownerDb.execute(sql`update terms set closed_at = now(), is_active = false where id = ${term.id}`)
  expect(await statusAndCode(await save(staf, other.id, { ...NOTES, statuses: one }))).toEqual([409, 'TERM_CLOSED'])
  expect((await (await read(staf, other.id)).json()).editable).toBe(false)
})

test('a meeting of a semester that never started can\'t be filled, as its nilai can\'t', async () => {
  const { staf, term, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  // Prepared, its start date gone by, while the running semester is still another one
  await ownerDb.execute(sql`update terms set is_active = false, started_at = null where id = ${term.id}`)
  const held = await meetingOn(HELD)
  const res = await save(staf, held.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'TERM_NOT_STARTED', message: 'Semester ini belum dimulai, jadi absensinya belum bisa diisi.' }])
  expect(await (await read(staf, held.id)).json()).toMatchObject({ editable: false, readOnlyReason: 'Semester ini belum dimulai, jadi absensinya belum bisa diisi.' })
})

test('students from Buat kelas kuliah are on every meeting from the semester start; a later joiner from the day they joined', async () => {
  const { staf, enrol, meetingOn } = await setup()
  await enrol('Ayu', '26FBS1001')
  await enrol('Budi', '26FBS1002', { source: 'manual', createdAt: '2026-10-01' })
  const names = async (date: string) => (await (await read(staf, (await meetingOn(date)).id)).json()).students.map((r: Row) => r.name)
  expect(await names('2026-08-03')).toEqual(['Ayu'])
  expect(await names('2026-09-28')).toEqual(['Ayu'])
  expect(await names(HELD)).toEqual(['Ayu', 'Budi'])
})

test('a student who left shows only on meetings before that day, but stays where they already have a status', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001', { leftAt: '2026-10-10' })
  const names = async (date: string) => (await (await read(staf, (await meetingOn(date)).id)).json()).students.map((r: Row) => r.name)
  expect(await names(HELD)).toEqual(['Ayu'])
  expect(await names('2026-10-12')).toEqual([])
  const m = await meetingOn('2026-10-12')
  expect(await statusAndCode(await save(staf, m.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'alpa' }] }))).toEqual([400, 'NOT_ON_LIST'])
  await ownerDb.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${ayu.profileId}, 'izin')`)
  expect(await names('2026-10-12')).toEqual(['Ayu'])
})

test('a save that sends some students leaves the rest; null empties a row', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const budi = await enrol('Budi', '26FBS1002')
  const m = await meetingOn(HELD)
  await save(staf, m.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'izin' }] })
  const res = await save(staf, m.id, { ...NOTES, statuses: [{ studentProfileId: budi.profileId, status: null }] })
  expect((await res.json()).students.map((r: Row) => [r.name, r.status])).toEqual([['Ayu', 'hadir'], ['Budi', null]])
})

test('Admin Sistem\'s audit view shows the per-student changes', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  await save(staf, m.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  const admin = await cookieFor(app, 'admin_sistem')
  const [entry] = (await (await call(app, 'GET', '/api/audit-logs?action=class_meeting.attendance_saved', { cookie: admin })).json()).items
  expect(entry.after).toEqual({ students: [{ studentProfileId: ayu.profileId, before: null, after: 'hadir' }], materi: { before: null, after: NOTES.materi }, metode: { before: null, after: NOTES.metode } })
})

// Filled absensi is protected; fill states, recap, the dosen's meetings
async function filled() {
  const s = await setup()
  const ayu = await s.enrol('Ayu', '26FBS1001')
  const budi = await s.enrol('Budi', '26FBS1002')
  const m = await s.meetingOn(HELD)
  expect((await save(s.staf, m.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })).status).toBe(200)
  return { ...s, ayu, budi, m }
}

test('a meeting with absensi can\'t be cancelled, deleted, or moved or reset to a date after today', async () => {
  const { staf, o, m, sari } = await filled()
  const body = (date: string) => ({ date, startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [sari.id] })
  expect(await statusAndCode(await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie: staf, json: { reason: 'Nyepi' } }))).toEqual([409, 'MEETING_HAS_ATTENDANCE'])
  expect(await statusAndCode(await call(app, 'PATCH', `/api/class-meetings/${m.id}`, { cookie: staf, json: body('2026-11-26') }))).toEqual([409, 'MEETING_HAS_ATTENDANCE'])
  // To another past date or today is fine, and the absensi stays with it
  expect((await call(app, 'PATCH', `/api/class-meetings/${m.id}`, { cookie: staf, json: body('2026-10-08') })).status).toBe(200)
  expect((await (await read(staf, m.id)).json()).students.find((r: Row) => r.name === 'Ayu').status).toBe('hadir')
  // Its week is 2026-12-07 now: that week's own meeting goes, so the reset pairs this one (not a coin toss between twins)
  await db.delete(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.originalDate, '2026-12-07')))
  await db.update(classMeetings).set({ needsCheck: true, originalDate: '2026-12-07' }).where(eq(classMeetings.id, m.id))
  expect(await statusAndCode(await call(app, 'POST', `/api/class-meetings/${m.id}/reset`, { cookie: staf }))).toEqual([409, 'MEETING_HAS_ATTENDANCE'])
  expect(await statusAndCode(await call(app, 'DELETE', `/api/class-meetings/${m.id}`, { cookie: staf }))).toEqual([409, 'MEETING_HAS_ATTENDANCE'])
})

test('Batalkan mata kuliah keeps its absensi and Pulihkan brings it back', async () => {
  const { staf, o, m } = await filled()
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie: staf })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie: staf })).status).toBe(200)
  expect((await (await read(staf, m.id)).json()).students.find((r: Row) => r.name === 'Ayu').status).toBe('hadir')
})

test('Buat kelas kuliah skips a kelas whose cancelled mata kuliah has absensi', async () => {
  const { staf, o, term, kelas, mk } = await filled()
  const { makePackage } = await import('./helpers.ts')
  await makePackage({ jurusan: 'FBS', level: 'd2', semester: 2, courseIds: [mk.id] })
  expect((await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie: staf })).status).toBe(200)
  const res = await call(app, 'POST', '/api/class-offerings/generate', { cookie: staf, json: { termId: term.id, cohorts: [{ cohortId: kelas.id, semester: 2 }] } })
  expect(res.status).toBe(200)
  expect(JSON.stringify(await res.json())).toContain('sudah ada absensinya')
  expect(await db.select().from(classOfferings).where(eq(classOfferings.id, o.id))).toHaveLength(1)
})

test('the Pertemuan list says how many are filled', async () => {
  const { staf, o } = await filled()
  const items = (await (await call(app, 'GET', `/api/class-offerings/${o.id}/meetings`, { cookie: staf })).json()).items
  const on = (d: string) => items.find((x: { date: string }) => x.date === d)
  expect(on(HELD).attendance).toEqual({ filled: 1, listed: 2 })
  expect(on('2026-10-12').attendance).toEqual({ filled: 0, listed: 2 })
  expect(on(FUTURE).attendance).toBeNull()
})

test('the recap counts each status and the empty held meetings per student', async () => {
  const { staf, o, ayu, budi, meetingOn } = await filled()
  const other = await meetingOn('2026-10-12')
  await save(staf, other.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'sakit' }, { studentProfileId: budi.profileId, status: 'alpa' }] })
  const items = (await (await call(app, 'GET', `/api/class-offerings/${o.id}/attendance-summary`, { cookie: staf })).json()).items
  // Mondays held by 2026-11-16 from 2026-08-03: 16
  expect(items).toEqual([
    { studentProfileId: ayu.profileId, nim: '26FBS1001', name: 'Ayu', hadir: 1, izin: 0, sakit: 1, alpa: 0, empty: 14 },
    { studentProfileId: budi.profileId, nim: '26FBS1002', name: 'Budi', hadir: 0, izin: 0, sakit: 0, alpa: 1, empty: 15 },
  ])
})

test('a dosen sees the meetings of their mata kuliah and their pengganti meetings, nothing else', async () => {
  const { o, sari, meetingOn } = await filled()
  const sariCookie = await loginAs(app, sari)
  expect((await call(app, 'GET', `/api/class-offerings/${o.id}/meetings`, { cookie: sariCookie })).status).toBe(200)
  const andi = await makeDosen({ name: 'Pak Andi' })
  const andiCookie = await loginAs(app, andi)
  expect((await call(app, 'GET', `/api/class-offerings/${o.id}/meetings`, { cookie: andiCookie })).status).toBe(404)
  const other = await meetingOn('2026-10-12')
  await db.insert(meetingLecturers).values({ meetingId: other.id, userId: andi.id })
  const mine = (await (await call(app, 'GET', '/api/me/meetings', { cookie: andiCookie })).json()).items
  expect(mine.map((x: { id: string; offering: { course: { code: string } } }) => [x.id, x.offering.course.code])).toEqual([[other.id, 'MK101']])
  expect((await (await call(app, 'GET', '/api/me/meetings', { cookie: sariCookie })).json()).items).toEqual([])
})

test('Beranda dosen: every active-semester meeting a dosen teaches, their own and as pengganti, not one handed to another', async () => {
  const { staf, o, sari, meetingOn } = await setup()
  const andi = await makeDosen({ name: 'Pak Andi' })
  const [asSari, asAndi] = [await loginAs(app, sari), await loginAs(app, andi)]
  const covered = await meetingOn('2026-10-12')
  const handed = await meetingOn('2026-10-19')
  await db.insert(meetingLecturers).values({ meetingId: covered.id, userId: andi.id })
  await db.delete(meetingLecturers).where(and(eq(meetingLecturers.meetingId, handed.id), eq(meetingLecturers.userId, sari.id)))
  const ids = async (cookie: string) => {
    const res = await call(app, 'GET', '/api/me/teaching-meetings', { cookie })
    expect(res.status).toBe(200)
    return ((await res.json()).items as { id: string; offering: { id: string } }[])
  }
  const sariMeetings = await ids(asSari)
  expect(sariMeetings.map((m) => m.id)).toEqual(expect.arrayContaining([covered.id, (await meetingOn(HELD)).id]))
  expect(sariMeetings.map((m) => m.id)).not.toContain(handed.id)
  expect(sariMeetings.every((m) => m.offering.id === o.id)).toBe(true)
  expect((await ids(asAndi)).map((m) => m.id)).toEqual([covered.id])
  expect((await call(app, 'GET', '/api/me/teaching-meetings', { cookie: staf })).status).toBe(403)
})

// Final review fixes
test('a student whose class row is gone stays listed and counted where they have a status, and can be emptied', async () => {
  const { staf, o, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  await save(staf, m.id, { ...NOTES, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  await db.delete(enrollments).where(eq(enrollments.studentProfileId, ayu.profileId))
  expect((await (await read(staf, m.id)).json()).students.map((r: Row) => [r.name, r.status])).toEqual([['Ayu', 'hadir']])
  const summary = (await (await call(app, 'GET', `/api/class-offerings/${o.id}/attendance-summary`, { cookie: staf })).json()).items
  expect(summary.map((r: { name: string; hadir: number }) => [r.name, r.hadir])).toEqual([['Ayu', 1]])
  expect((await save(staf, m.id, { statuses: [{ studentProfileId: ayu.profileId, status: null }] })).status).toBe(200)
})

test('a dosen set after the jadwal teaches the past meetings that had no dosen, so they can fill them', async () => {
  const staf = await cookieFor(app)
  const term = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: (await makeCohort({ intakeYear: 2026, label: 'B' })).id, courseId: (await makeCourse('MK102', 3)).id, semester: 1 }).returning())
  await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie: staf, json: { slots: [{ day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }] } })
  const sari = await makeDosen({ name: 'Bu Sari' })
  await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie: staf, json: { userIds: [sari.id] } })
  const early = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, '2026-08-03'))))
  expect((await read(await loginAs(app, sari), early.id)).status).toBe(200)
})

test('a save without materi and metode leaves the ones someone else wrote', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  expect((await save(staf, m.id, { ...NOTES, statuses: [] })).status).toBe(200)
  const res = await save(staf, m.id, { statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  expect((await res.json()).meeting).toMatchObject(NOTES)
})

// Materi Pokok and Metode Pembelajaran are required (owner, 2026-12-26): a filled meeting has both after every save
test('a save that would leave a filled meeting without Materi Pokok or Metode Pembelajaran is refused, naming what is missing, and writes nothing', async () => {
  const { staf, sari, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  const statuses = [{ studentProfileId: ayu.profileId, status: 'hadir' }]
  const refused = async (json: object, missing: string, as = staf) => {
    const res = await save(as, m.id, json)
    expect([res.status, (await res.json()).error]).toEqual([400, { code: 'MATERI_METODE_REQUIRED', message: `Isi ${missing} dulu. Kalau kolomnya tidak ada, muat ulang halaman.` }])
  }
  const both = 'Materi Pokok dan Metode Pembelajaran'
  await refused({ statuses }, both)
  await refused({ statuses }, both, await loginAs(app, sari))
  await refused({ materi: null, metode: null, statuses }, both)
  await refused({ materi: '  ', metode: NOTES.metode, statuses }, 'Materi Pokok')
  await refused({ materi: NOTES.materi, metode: ' \n ', statuses }, 'Metode Pembelajaran')
  // Without a status too: one of the two alone is half a record
  await refused({ materi: NOTES.materi, statuses: [] }, 'Metode Pembelajaran')
  await refused({ metode: NOTES.metode, statuses: [] }, 'Materi Pokok')
  expect(await (await read(staf, m.id)).json()).toMatchObject({ meeting: { materi: null, metode: null }, students: [{ status: null }] })
  expect([...(await ownerDb.execute(sql`select 1 from audit_logs where action = 'class_meeting.attendance_saved'`))]).toEqual([])
  // Once both are there neither can be emptied while a status stands
  expect((await save(staf, m.id, { ...NOTES, statuses })).status).toBe(200)
  await refused({ materi: null, statuses: [] }, 'Materi Pokok')
  await refused({ metode: null, statuses: [] }, 'Metode Pembelajaran')
})

// Catatan is optional (owner, 2026-12-26): for the dosen, Staf Akademik and Pimpinan, not for students
test('Catatan is optional: saved, kept, emptied and audited on its own, but never without Materi Pokok and Metode Pembelajaran', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  const statuses = [{ studentProfileId: ayu.profileId, status: 'hadir' }]
  const catatanOf = async () => (await (await read(staf, m.id)).json()).meeting.catatan
  // Alone it is half a record, as a status alone is
  expect(await statusAndCode(await save(staf, m.id, { catatan: 'Proyektor rusak', statuses: [] }))).toEqual([400, 'MATERI_METODE_REQUIRED'])
  expect((await save(staf, m.id, { ...NOTES, statuses })).status).toBe(200)
  expect(await catatanOf()).toBeNull()
  expect((await save(staf, m.id, { catatan: ' Proyektor rusak ', statuses: [] })).status).toBe(200)
  // Not sent, so kept
  expect((await save(staf, m.id, { statuses: [{ studentProfileId: ayu.profileId, status: 'izin' }] })).status).toBe(200)
  expect(await catatanOf()).toBe('Proyektor rusak')
  expect((await save(staf, m.id, { catatan: ' ', statuses: [] })).status).toBe(200)
  expect(await catatanOf()).toBeNull()
  const logs = [...(await ownerDb.execute(sql`select after->'catatan' as c from audit_logs where action = 'class_meeting.attendance_saved' and after ? 'catatan' order by created_at`))]
  expect(logs).toEqual([{ c: { before: null, after: 'Proyektor rusak' } }, { c: { before: 'Proyektor rusak', after: null } }])
  expect((await save(staf, m.id, { catatan: 'x'.repeat(1001), statuses: [] })).status).toBe(422)
})

test('absensi filled before the two were required asks for both at its next change', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  await ownerDb.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${ayu.profileId}, 'alpa')`)
  const statuses = [{ studentProfileId: ayu.profileId, status: 'izin' }]
  expect(await (await read(staf, m.id)).json()).toMatchObject({ editable: true, meeting: { materi: null, metode: null }, students: [{ status: 'alpa' }] })
  expect(await statusAndCode(await save(staf, m.id, { statuses }))).toEqual([400, 'MATERI_METODE_REQUIRED'])
  expect((await save(staf, m.id, { ...NOTES, statuses })).status).toBe(200)
})

test('absensi filled on the wrong meeting can be emptied whole, statuses, both notes and catatan, and the meeting then deleted', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  const remove = () => call(app, 'DELETE', `/api/class-meetings/${m.id}`, { cookie: staf })
  await save(staf, m.id, { ...NOTES, catatan: 'Salah kelas', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  expect(await statusAndCode(await remove())).toEqual([409, 'MEETING_HAS_ATTENDANCE'])
  const res = await save(staf, m.id, { materi: null, metode: null, catatan: null, statuses: [{ studentProfileId: ayu.profileId, status: null }] })
  expect([res.status, await res.json()]).toMatchObject([200, { meeting: { materi: null, metode: null, catatan: null }, students: [{ status: null }] }])
  expect((await remove()).status).toBe(204)
})

// SAK-79: a meeting counts in the recap once it has started (WITA) or has absensi, and never when dated after the Tutup day
test('the recap counts a meeting from its start, or its absensi, and none dated after the day of Tutup', async () => {
  const { staf, o, ayu, term, meetingOn } = await filled()
  const empty = async () => ((await (await call(app, 'GET', `/api/class-offerings/${o.id}/attendance-summary`, { cookie: staf })).json()).items as { studentProfileId: string; empty: number }[])
    .find((r) => r.studentProfileId === ayu.profileId)!.empty
  expect(await empty()).toBe(15)
  // Moved to today (Saturday 2026-11-21, 12:00 WITA): not yet at 13:00, counted from 11:00
  const moved = await meetingOn('2026-11-23')
  await ownerDb.update(classMeetings).set({ date: '2026-11-21', startsAt: '13:00', endsAt: '15:00' }).where(eq(classMeetings.id, moved.id))
  expect(await empty()).toBe(15)
  await ownerDb.update(classMeetings).set({ startsAt: '11:00', endsAt: '13:00' }).where(eq(classMeetings.id, moved.id))
  expect(await empty()).toBe(16)
  // Tutup on 2026-11-10: the meetings of 16 and 21 Nov can't be filled any more, so they don't count
  await ownerDb.execute(sql`update terms set closed_at = '2026-11-10T09:00:00+08:00' where id = ${term.id}`)
  expect(await empty()).toBe(14)
})
