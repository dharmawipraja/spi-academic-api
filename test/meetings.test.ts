import { asc, eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { employeeCourses } from '../src/modules/employees/schema.ts'
import { expectedMeetings, syncMeetings } from '../src/modules/offerings/meetings.ts'
import { classMeetings, classOfferings, meetingLecturers, offeringLecturers, offeringSlots } from '../src/modules/offerings/schema.ts'
import { rooms } from '../src/modules/rooms/schema.ts'
import { call, cookieFor, createUser, makeCohort, makeCourse, makeDosen, makeTerm, ownerDb } from './helpers.ts'

const app = createApp()

// Pertemuan: one row per meeting, built from the weekly jadwal (spec 2026-11-21-pertemuan-design.md)

async function offering(opts: { isActive?: boolean } = {}) {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: opts.isActive ?? true })
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const [o] = await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning({ id: classOfferings.id })
  return { term, kelas, mk, id: o.id }
}

test('a meeting needs an end after its start and a reason when cancelled', async () => {
  const { id } = await offering()
  const insert = (endsAt: string, reason: string | null) => ownerDb.execute(sql`insert into class_meetings (offering_id, original_date, original_starts_at, date, starts_at, ends_at, cancelled_reason)
    values (${id}, '2027-09-06', '08:00', '2027-09-06', '08:00', ${endsAt}, ${reason})`)
  await expect(insert('08:00', null)).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_time_order' } })
  await expect(insert('10:00', '  ')).rejects.toMatchObject({ cause: { constraint_name: 'class_meetings_reason' } })
  await expect(insert('10:00', 'Nyepi')).resolves.toBeDefined()
})

// A ganjil 2027 term runs 2027-08-01 to 2028-01-31: 27 Mondays (2027-08-02 to 2028-01-31), 26 Wednesdays. Real today is
// before it, so API calls see every meeting as future; syncMeetings with a `today` of 2027-10-15 plays mid-semester
// (11 Mondays and 11 Wednesdays on or before it).
const MID = '2027-10-15'
const SENIN = { day: 1, startsAt: '08:00', endsAt: '10:00', roomId: null }

async function scheduled(slots: { day: number; startsAt: string; endsAt: string; roomId: string | null }[] = [SENIN]) {
  const cookie = await cookieFor(app)
  const o = await offering()
  const sari = await makeDosen({ name: 'Bu Sari' })
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: [sari.id] } })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${o.id}/slots`, { cookie, json: { slots } })).status).toBe(200)
  const actor = { id: (await createUser({ roles: ['staf_akademik'] })).id, ip: null }
  return { ...o, cookie, sari, actor }
}
const meetings = (offeringId: string) => db.select().from(classMeetings).where(eq(classMeetings.offeringId, offeringId)).orderBy(asc(classMeetings.date), asc(classMeetings.startsAt))
const lecturersOf = async (meetingId: string) => (await db.select().from(meetingLecturers).where(eq(meetingLecturers.meetingId, meetingId))).map((r) => r.userId)
const at = (rows: Awaited<ReturnType<typeof meetings>>, date: string) => rows.find((m) => m.date === date)!

test('expectedMeetings lists every matching weekday between the dates, inclusive, in date then time order', () => {
  expect(expectedMeetings([SENIN], '2027-08-02', '2027-08-16').map((m) => m.originalDate)).toEqual(['2027-08-02', '2027-08-09', '2027-08-16'])
  const two = expectedMeetings([{ ...SENIN, startsAt: '13:00', endsAt: '15:00' }, SENIN, { ...SENIN, day: 3 }], '2027-08-01', '2027-08-09')
  expect(two.map((m) => `${m.originalDate} ${m.startsAt}`)).toEqual(['2027-08-02 08:00', '2027-08-02 13:00', '2027-08-04 08:00', '2027-08-09 08:00', '2027-08-09 13:00'])
  expect(two[0]).toEqual({ originalDate: '2027-08-02', originalStartsAt: '08:00', startsAt: '08:00', endsAt: '10:00', roomId: null })
})

test('saving a weekly jadwal creates one meeting per week from the semester start, with the mata kuliah dosen', async () => {
  const { id, sari } = await scheduled()
  const rows = await meetings(id)
  expect(rows).toHaveLength(27)
  expect([rows[0].date, rows[26].date]).toEqual(['2027-08-02', '2028-01-31'])
  expect(rows.every((m) => !m.edited && m.originalDate === m.date && m.startsAt === '08:00:00' && m.endsAt === '10:00:00')).toBe(true)
  expect(await lecturersOf(rows[5].id)).toEqual([sari.id])
})

test('saving the same jadwal again changes nothing and keeps meeting ids', async () => {
  const { id, cookie } = await scheduled()
  const before = await meetings(id)
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [SENIN] } })).status).toBe(200)
  const after = await meetings(id)
  expect(after.map((m) => [m.id, m.updatedAt.getTime()])).toEqual(before.map((m) => [m.id, m.updatedAt.getTime()]))
})

test('changing the jadwal moves future unedited meetings and leaves past, edited and cancelled ones', async () => {
  const { id, actor } = await scheduled()
  const [lab] = await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning()
  await db.update(classMeetings).set({ edited: true, roomId: lab.id }).where(eq(classMeetings.date, '2027-11-01'))
  await db.update(classMeetings).set({ edited: true, cancelledReason: 'Nyepi' }).where(eq(classMeetings.date, '2027-11-08'))
  await db.update(offeringSlots).set({ startsAt: '09:00', endsAt: '11:00' }).where(eq(offeringSlots.offeringId, id))
  expect(await syncMeetings(db, id, actor, MID)).toEqual({ created: 0, updated: 14, removed: 0, flagged: 0 })
  const rows = await meetings(id)
  expect(rows).toHaveLength(27)
  expect(rows.filter((m) => m.startsAt === '08:00:00').map((m) => m.date)).toEqual([...rows.slice(0, 11).map((m) => m.date), '2027-11-01', '2027-11-08'])
  expect(at(rows, '2027-11-15')).toMatchObject({ startsAt: '09:00:00', endsAt: '11:00:00', originalStartsAt: '09:00:00' })
})

test('moving the row from Senin to Rabu mid-semester adds future Rabu meetings only, removes future Senin ones, and flags the edited Senin one', async () => {
  const { id, actor } = await scheduled()
  await db.update(classMeetings).set({ edited: true, startsAt: '13:00', endsAt: '15:00' }).where(eq(classMeetings.date, '2027-11-01'))
  await db.update(offeringSlots).set({ day: 3 }).where(eq(offeringSlots.offeringId, id))
  expect(await syncMeetings(db, id, actor, MID)).toEqual({ created: 15, updated: 0, removed: 15, flagged: 1 })
  const rows = await meetings(id)
  expect(rows).toHaveLength(11 + 1 + 15)
  expect(rows.filter((m) => m.needsCheck).map((m) => m.date)).toEqual(['2027-11-01'])
  expect(rows.filter((m) => m.date <= MID).every((m) => new Date(`${m.date}T00:00:00Z`).getUTCDay() === 1)).toBe(true)
  expect(rows.filter((m) => m.date > MID && !m.needsCheck).every((m) => new Date(`${m.date}T00:00:00Z`).getUTCDay() === 3)).toBe(true)
  // Saving it back to Senin ties the edited one again
  await db.update(offeringSlots).set({ day: 1 }).where(eq(offeringSlots.offeringId, id))
  await syncMeetings(db, id, actor, MID)
  expect(at(await meetings(id), '2027-11-01')).toMatchObject({ needsCheck: false, startsAt: '13:00:00' })
})

test('a jadwal set for the first time mid-semester still creates the weeks already passed', async () => {
  const o = await offering()
  const actor = { id: null, ip: null }
  await db.insert(offeringSlots).values({ offeringId: o.id, ...SENIN })
  expect(await syncMeetings(db, o.id, actor, MID)).toMatchObject({ created: 27 })
  expect((await meetings(o.id))[0].date).toBe('2027-08-02')
})

test('changing the mata kuliah dosen updates future unedited meetings only', async () => {
  const { id, sari, actor } = await scheduled()
  const andi = await makeDosen({ name: 'Pak Andi' })
  await db.update(classMeetings).set({ edited: true }).where(eq(classMeetings.date, '2027-11-01'))
  await db.update(offeringLecturers).set({ userId: andi.id }).where(eq(offeringLecturers.offeringId, id))
  await syncMeetings(db, id, actor, MID)
  const rows = await meetings(id)
  expect(await lecturersOf(at(rows, '2027-10-11').id)).toEqual([sari.id])
  expect(await lecturersOf(at(rows, '2027-11-01').id)).toEqual([sari.id])
  expect(await lecturersOf(at(rows, '2027-11-08').id)).toEqual([andi.id])
})

test('PUT lecturers and Isi dosen otomatis reach the meetings', async () => {
  const { id, cookie } = await scheduled()
  const andi = await makeDosen({ name: 'Pak Andi' })
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [andi.id] } })).status).toBe(200)
  expect(await lecturersOf((await meetings(id))[0].id)).toEqual([andi.id])
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [] } })).status).toBe(200)
  expect(await lecturersOf((await meetings(id))[0].id)).toEqual([])
  const [o] = await db.select().from(classOfferings).where(eq(classOfferings.id, id))
  await db.insert(employeeCourses).values({ userId: andi.id, courseId: o.courseId })
  expect((await (await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: o.termId } })).json()).filled).toBe(1)
  expect(await lecturersOf((await meetings(id))[0].id)).toEqual([andi.id])
})

test('shortening the semester removes later unedited meetings and flags later edited ones', async () => {
  const { id, term, cookie } = await scheduled()
  await db.update(classMeetings).set({ edited: true, startsAt: '13:00', endsAt: '15:00' }).where(eq(classMeetings.date, '2028-01-10'))
  expect((await call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: '2027-08-01', endsOn: '2027-12-31' } })).status).toBe(200)
  const rows = await meetings(id)
  expect(rows).toHaveLength(23)
  expect(rows.filter((m) => m.date > '2027-12-31').map((m) => [m.date, m.needsCheck])).toEqual([['2028-01-10', true]])
})

test('a cancelled mata kuliah keeps its meetings; Pulihkan brings them back and syncs the future ones', async () => {
  const { id, cookie } = await scheduled()
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [{ ...SENIN, startsAt: '09:00', endsAt: '11:00' }] } })).status).toBe(200)
  expect((await meetings(id)).every((m) => m.startsAt === '08:00:00')).toBe(true)
  expect((await call(app, 'POST', `/api/class-offerings/${id}/restore`, { cookie })).status).toBe(200)
  const rows = await meetings(id)
  expect(rows).toHaveLength(27)
  expect(rows.every((m) => m.startsAt === '09:00:00')).toBe(true)
})
