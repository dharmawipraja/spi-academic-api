import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { classMeetings, classOfferings, enrollments, meetingLecturers } from '../src/modules/offerings/schema.ts'
import { call, cookieFor, loginAs, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm, ownerDb } from './helpers.ts'

const app = createApp()

// Absensi: one row per filled student per meeting (spec 2026-11-21-absensi-design.md)

test('a meeting with absensi can\'t be deleted, and materi is at most 1000 characters', async () => {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: (await makeCourse('MK101', 3)).id, semester: 1 }).returning()
  const [m] = [...(await ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at)
    values (${o.id}, '2027-09-06', '08:00', '2027-09-06', '08:00', '10:00') returning id`))] as { id: string }[]
  const s = await makeStudent({ cohortId: kelas.id, nim: '27FBS1001' })
  await ownerDb.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${s.profileId}, 'hadir')`)
  await expect(ownerDb.execute(sql`delete from class_meetings where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'meeting_attendance_meeting_id_class_meetings_id_fk' } })
  await expect(ownerDb.execute(sql`update class_meetings set materi = ${'x'.repeat(1001)} where id = ${m.id}`)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_materi_length' } })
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
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning()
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
  const meetingOn = async (date: string) => (await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, o.id), eq(classMeetings.date, date))))[0]
  return { staf, term, kelas, mk, o, sari, enrol, meetingOn }
}
type Row = { studentProfileId: string; name: string; status: string | null }
const read = async (cookie: string, id: string) => call(app, 'GET', `/api/class-meetings/${id}/attendance`, { cookie })
const save = (cookie: string, id: string, json: object) => call(app, 'PUT', `/api/class-meetings/${id}/attendance`, { cookie, json })
const code = async (res: Response) => [res.status, (await res.json()).error?.code]

test('Staf Akademik fills a held meeting: statuses, materi, audit', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const budi = await enrol('Budi', '26FBS1002')
  const m = await meetingOn(HELD)
  const before = await (await read(staf, m.id)).json()
  expect(before).toMatchObject({ editable: true, readOnlyReason: null, meeting: { id: m.id, date: HELD, materi: null } })
  expect(before.students.map((r: Row) => [r.name, r.status])).toEqual([['Ayu', null], ['Budi', null]])
  const res = await save(staf, m.id, { materi: ' Service sequence ', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'sakit' }] })
  expect(res.status).toBe(200)
  const after = await res.json()
  expect(after.meeting.materi).toBe('Service sequence')
  expect(after.students.map((r: Row) => r.status)).toEqual(['hadir', 'sakit'])
  const [log] = [...(await ownerDb.execute(sql`select after from audit_logs where action = 'class_meeting.attendance_saved'`))] as { after: { students: unknown[]; materi: unknown } }[]
  expect(log.after.students).toHaveLength(2)
  expect(log.after.materi).toEqual({ before: null, after: 'Service sequence' })
  // Saving the same again writes no audit row
  await save(staf, m.id, { materi: 'Service sequence', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  expect([...(await ownerDb.execute(sql`select 1 from audit_logs where action = 'class_meeting.attendance_saved'`))]).toHaveLength(1)
})

test('a dosen fills only meetings where they are one of the dosen; others are 404', async () => {
  const { staf, sari, enrol, meetingOn, kelas, term } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  const sariCookie = await loginAs(app, sari)
  expect((await save(sariCookie, m.id, { materi: null, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })).status).toBe(200)
  // Another dosen's mata kuliah
  const andi = await makeDosen({ name: 'Pak Andi' })
  const andiCookie = await loginAs(app, andi)
  expect(await code(await read(andiCookie, m.id))).toEqual([404, 'MEETING_NOT_FOUND'])
  // Sari's own mata kuliah's meeting given to a dosen pengganti: Andi fills it, Sari can't
  const other = await meetingOn('2026-10-12')
  await db.delete(meetingLecturers).where(eq(meetingLecturers.meetingId, other.id))
  await db.insert(meetingLecturers).values({ meetingId: other.id, userId: andi.id })
  expect((await read(andiCookie, other.id)).status).toBe(200)
  expect(await code(await save(sariCookie, other.id, { materi: null, statuses: [] }))).toEqual([404, 'MEETING_NOT_FOUND'])
  void staf; void kelas; void term
})

test('a future, cancelled, closed-semester or cancelled-mata-kuliah meeting can\'t be filled', async () => {
  const { staf, o, term, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const one = [{ studentProfileId: ayu.profileId, status: 'hadir' }]
  const future = await meetingOn(FUTURE)
  expect(await (await read(staf, future.id)).json()).toMatchObject({ editable: false, readOnlyReason: expect.any(String) })
  expect(await code(await save(staf, future.id, { materi: null, statuses: one }))).toEqual([409, 'MEETING_NOT_HELD'])
  const held = await meetingOn(HELD)
  await call(app, 'POST', `/api/class-meetings/${held.id}/cancel`, { cookie: staf, json: { reason: 'Nyepi' } })
  expect(await code(await save(staf, held.id, { materi: null, statuses: one }))).toEqual([409, 'MEETING_CANCELLED'])
  const other = await meetingOn('2026-10-12')
  await call(app, 'POST', `/api/class-offerings/${o.id}/cancel`, { cookie: staf })
  expect(await code(await save(staf, other.id, { materi: null, statuses: one }))).toEqual([409, 'CLASS_CANCELLED'])
  await call(app, 'POST', `/api/class-offerings/${o.id}/restore`, { cookie: staf })
  await ownerDb.execute(sql`update terms set closed_at = now(), is_active = false where id = ${term.id}`)
  expect(await code(await save(staf, other.id, { materi: null, statuses: one }))).toEqual([409, 'TERM_CLOSED'])
  expect((await (await read(staf, other.id)).json()).editable).toBe(false)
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
  expect(await code(await save(staf, m.id, { materi: null, statuses: [{ studentProfileId: ayu.profileId, status: 'alpa' }] }))).toEqual([400, 'NOT_ON_LIST'])
  await ownerDb.execute(sql`insert into meeting_attendance (meeting_id, student_profile_id, status) values (${m.id}, ${ayu.profileId}, 'izin')`)
  expect(await names('2026-10-12')).toEqual(['Ayu'])
})

test('a save that sends some students leaves the rest; null empties a row', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const budi = await enrol('Budi', '26FBS1002')
  const m = await meetingOn(HELD)
  await save(staf, m.id, { materi: null, statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }, { studentProfileId: budi.profileId, status: 'izin' }] })
  const res = await save(staf, m.id, { materi: null, statuses: [{ studentProfileId: budi.profileId, status: null }] })
  expect((await res.json()).students.map((r: Row) => [r.name, r.status])).toEqual([['Ayu', 'hadir'], ['Budi', null]])
})

test('Admin Sistem\'s audit view hides the per-student changes', async () => {
  const { staf, enrol, meetingOn } = await setup()
  const ayu = await enrol('Ayu', '26FBS1001')
  const m = await meetingOn(HELD)
  await save(staf, m.id, { materi: 'Mise en place', statuses: [{ studentProfileId: ayu.profileId, status: 'hadir' }] })
  const admin = await cookieFor(app, 'admin_sistem')
  const [entry] = (await (await call(app, 'GET', '/api/audit-logs?action=class_meeting.attendance_saved', { cookie: admin })).json()).items
  expect(entry.after).toEqual({ materi: { before: null, after: 'Mise en place' } })
})
