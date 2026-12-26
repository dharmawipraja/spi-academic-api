import { and, asc, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { employeeCourses } from '../src/modules/employees/schema.ts'
import { expectedMeetings, listMeetings, meetingsBetween, syncMeetings } from '../src/modules/offerings/meetings.ts'
import { classMeetings, classOfferings, deletedMeetings, enrollments, meetingAttendance, meetingLecturers, offeringLecturers, offeringSlots } from '../src/modules/offerings/schema.ts'
import { rooms } from '../src/modules/rooms/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, createUser, makeCohort, makeCourse, makeDosen, makeStudent, makeTerm, ownerDb, statusAndCode } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

// Pertemuan: one row per meeting, built from the weekly jadwal

async function offering(opts: { isActive?: boolean } = {}) {
  const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: opts.isActive ?? true })
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const o = firstRow(await db.insert(classOfferings).values({ termId: term.id, cohortId: kelas.id, courseId: mk.id, semester: 1 }).returning({ id: classOfferings.id }))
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

// A ganjil 2027 term runs 2027-08-01 to 2028-01-31: 27 Mondays (2027-08-02 to 2028-01-31), 26 Wednesdays. The clock (Date
// only; timers and the database keep theirs) is held before it, so API calls see every meeting as future; syncMeetings with
// a `today` of 2027-10-15 plays mid-semester (11 Mondays and 11 Wednesdays on or before it).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-21T12:00:00+08:00') })
})
afterEach(() => {
  vi.useRealTimers()
})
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
// ISO weekday of a YYYY-MM-DD day, Senin 1 to Minggu 7
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7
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
  expect([defined(rows[0]).date, defined(rows[26]).date]).toEqual(['2027-08-02', '2028-01-31'])
  expect(rows.every((m) => !m.edited && m.originalDate === m.date && m.startsAt === '08:00:00' && m.endsAt === '10:00:00')).toBe(true)
  expect(await lecturersOf(defined(rows[5]).id)).toEqual([sari.id])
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
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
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
  expect(defined((await meetings(o.id))[0]).date).toBe('2027-08-02')
})

test('a dosen or jadwal change before today\'s meeting starts reaches it; once it has started, or its absensi is filled, it stays as held', async () => {
  const { id, sari, actor } = await scheduled([{ ...SENIN, startsAt: '13:00', endsAt: '15:00' }])
  const andi = await makeDosen({ name: 'Pak Andi' })
  const change = async (userId: string, startsAt: string, endsAt: string, today: string, time: string) => {
    await db.update(offeringLecturers).set({ userId }).where(eq(offeringLecturers.offeringId, id))
    await db.update(offeringSlots).set({ startsAt, endsAt }).where(eq(offeringSlots.offeringId, id))
    await syncMeetings(db, id, actor, today, time)
    const m = at(await meetings(id), today)
    return [await lecturersOf(m.id), m.startsAt]
  }
  // Monday 11 Oct at 09:00, before the 13:00 class: it follows
  expect(await change(andi.id, '15:00', '17:00', '2027-10-11', '09:00')).toEqual([[andi.id], '15:00:00'])
  expect(await lecturersOf(at(await meetings(id), '2027-10-04').id)).toEqual([sari.id])
  // At 15:00 it has started (Pak Andi taught it, the absensi comes tonight): it stays
  expect(await change(sari.id, '08:00', '10:00', '2027-10-11', '15:00')).toEqual([[andi.id], '15:00:00'])
  // Monday 18 Oct, its absensi filled this morning (an early class): it stays as it was held
  const s = await makeStudent({ nim: '27FBS2001', jurusan: 'FBS', level: 'd2' })
  await db.insert(meetingAttendance).values({ meetingId: at(await meetings(id), '2027-10-18').id, studentProfileId: s.profileId, status: 'hadir' })
  expect(await change(andi.id, '18:00', '20:00', '2027-10-18', '07:00')).toEqual([[sari.id], '08:00:00'])
})

// SAK-25 and SAK-46: a meeting today is still to come until it starts or its absensi is filled, so a morning move of the
// weekly row takes the old day's afternoon meeting away and gives the new day's afternoon its meeting. Monday 11 Oct.
test.each([
  ['09:00, before it starts: it goes', '09:00', false, [false, true, true]],
  ['14:00, it has started: it stays', '14:00', false, [true, true, true]],
  ['07:00 with its absensi filled: it stays', '07:00', true, [true, true, true]],
])('moving Senin 13:00 to Selasa at %s', async (_, time, absensi, want) => {
  const { id, actor } = await scheduled([{ ...SENIN, startsAt: '13:00', endsAt: '15:00' }])
  if (absensi) {
    const s = await makeStudent({ nim: '27FBS2001', jurusan: 'FBS', level: 'd2' })
    await db.insert(meetingAttendance).values({ meetingId: at(await meetings(id), '2027-10-11').id, studentProfileId: s.profileId, status: 'hadir' })
  }
  await db.update(offeringSlots).set({ day: 2 }).where(eq(offeringSlots.offeringId, id))
  await syncMeetings(db, id, actor, '2027-10-11', time)
  const rows = await meetings(id)
  // Today's Senin, the new Selasa tomorrow, last week's Senin
  expect([!!at(rows, '2027-10-11'), !!at(rows, '2027-10-12'), !!at(rows, '2027-10-04')]).toEqual(want)
})

test.each([
  ['08:00, before 13:00: today gets it', '08:00', '13:00:00'],
  ['13:00, the time has come: it doesn\'t', '13:00', null],
])('moving Selasa 08:00 onto Senin 13:00 at %s', async (_, time, want) => {
  const { id, actor } = await scheduled([{ day: 2, startsAt: '08:00', endsAt: '10:00', roomId: null }])
  await db.update(offeringSlots).set({ day: 1, startsAt: '13:00', endsAt: '15:00' }).where(eq(offeringSlots.offeringId, id))
  await syncMeetings(db, id, actor, '2027-10-11', time)
  const rows = await meetings(id)
  // Today, last week's Selasa (held, kept), last week's Senin (passed, not made), next Senin
  expect([at(rows, '2027-10-11')?.startsAt ?? null, !!at(rows, '2027-10-05'), !!at(rows, '2027-10-04'), !!at(rows, '2027-10-18')]).toEqual([want, true, false, true])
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

// SAK-88 (owner, 2026-12-13): an edited meeting still taught by the old class dosen takes the new one; a real dosen
// pengganti stays, and so does a meeting already held
test('a new class dosen takes over meetings to come that were edited only for room or time, or cancelled; a dosen pengganti stays', async () => {
  const { id, cookie, sari, actor } = await scheduled()
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  const andi = await makeDosen({ name: 'Pak Andi' })
  const budi = await makeDosen({ name: 'Pak Budi' })
  const rows = await meetings(id)
  const patch = (m: { id: string; date: string }, json: object) => call(app, 'PATCH', `/api/class-meetings/${m.id}`, { cookie, json: { date: m.date, startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [sari.id], ...json } })
  const roomOnly = at(rows, '2027-08-09'), pengganti = at(rows, '2027-08-16'), cancelled = at(rows, '2027-08-23'), plain = at(rows, '2027-08-30')
  expect((await patch(roomOnly, { roomId: lab.id })).status).toBe(200)
  expect((await patch(pengganti, { lecturerIds: [budi.id] })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-meetings/${cancelled.id}/cancel`, { cookie, json: { reason: 'Nyepi' } })).status).toBe(200)
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [andi.id] } })).status).toBe(200)
  expect(await lecturersOf(roomOnly.id)).toEqual([andi.id])
  expect(await lecturersOf(cancelled.id)).toEqual([andi.id])
  expect(await lecturersOf(plain.id)).toEqual([andi.id])
  expect(await lecturersOf(pengganti.id)).toEqual([budi.id])
  // The room change itself stays
  expect((await meetings(id)).find((m) => m.id === roomOnly.id)).toMatchObject({ edited: true, roomId: lab.id })
  // A meeting already held keeps who taught it, edited or not
  await db.update(classMeetings).set({ edited: true }).where(eq(classMeetings.date, '2027-10-04'))
  await db.update(offeringLecturers).set({ userId: budi.id }).where(eq(offeringLecturers.offeringId, id))
  await syncMeetings(db, id, actor, MID, '12:00', [andi.id])
  const after = await meetings(id)
  expect(await lecturersOf(at(after, '2027-10-04').id)).toEqual([andi.id])
  expect(await lecturersOf(at(after, '2027-11-01').id)).toEqual([budi.id])
})

test('PUT lecturers and Isi dosen otomatis reach the meetings', async () => {
  const { id, cookie } = await scheduled()
  const andi = await makeDosen({ name: 'Pak Andi' })
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [andi.id] } })).status).toBe(200)
  expect(await lecturersOf(defined((await meetings(id))[0]).id)).toEqual([andi.id])
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [] } })).status).toBe(200)
  expect(await lecturersOf(defined((await meetings(id))[0]).id)).toEqual([])
  const o = firstRow(await db.select().from(classOfferings).where(eq(classOfferings.id, id)))
  await db.insert(employeeCourses).values({ userId: andi.id, courseId: o.courseId })
  expect((await (await call(app, 'POST', '/api/class-offerings/fill-lecturers', { cookie, json: { termId: o.termId } })).json()).filled).toBe(1)
  expect(await lecturersOf(defined((await meetings(id))[0]).id)).toEqual([andi.id])
})

test('shortening the semester removes later unedited meetings and flags later edited ones', async () => {
  const { id, term, cookie } = await scheduled()
  await db.update(classMeetings).set({ edited: true, startsAt: '13:00', endsAt: '15:00' }).where(eq(classMeetings.date, '2028-01-10'))
  expect((await call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: '2027-08-01', endsOn: '2027-12-31' } })).status).toBe(200)
  const rows = await meetings(id)
  expect(rows).toHaveLength(23)
  expect(rows.filter((m) => m.date > '2027-12-31').map((m) => [m.date, m.needsCheck])).toEqual([['2028-01-10', true]])
})

test('the semester start can\'t move past a meeting that has absensi: its students would drop off that list', async () => {
  const { id, term, cookie } = await scheduled()
  const s = await makeStudent({ nim: '27FBS2001', jurusan: 'FBS', level: 'd2' })
  const held = (await meetings(id)).find((m) => m.date === '2027-08-16')!
  await db.insert(meetingAttendance).values({ meetingId: held.id, studentProfileId: s.profileId, status: 'hadir' })
  const late = await call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: '2027-08-17', endsOn: '2028-01-31' } })
  expect([late.status, (await late.json()).error]).toEqual([400, { code: 'TERM_STARTED', message: 'Sudah ada absensi pertemuan 16 Agu 2027, jadi tanggal mulai semester paling lambat hari itu.' }])
  expect((await call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: '2027-08-16', endsOn: '2028-01-31' } })).status).toBe(200)
})

test('a running semester\'s start can\'t move past a meeting already gone by, until that meeting is cancelled', async () => {
  const cookie = await cookieFor(app)
  const { id, term } = await offering()
  const parts = witaDate(new Date()).split('-').map(Number)
  const y = defined(parts[0], 'year')
  const mo = defined(parts[1], 'month')
  const d = defined(parts[2], 'day')
  const day = (n: number) => new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10)
  // A ganjil starts in its own academic year (TERM_DATES), so the fixture's year follows the dates it is moved to
  await db.update(terms).set({ academicYear: Number(day(-10).slice(0, 4)), startsOn: day(-30), endsOn: day(120) }).where(eq(terms.id, term.id))
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [{ ...SENIN, day: weekdayOf(day(-20)) }] } })).status).toBe(200)
  const move = () => call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: day(-10), endsOn: day(120) } })
  const late = await move()
  expect([late.status, (await late.json()).error?.code]).toEqual([400, 'TERM_STARTED'])
  for (const m of (await meetings(id)).filter((x) => x.date < day(-10))) await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: 'Belum mulai' } })
  expect((await move()).status).toBe(200)
})

test('a cancelled mata kuliah keeps its meetings; Pulihkan brings them back and syncs the future ones', async () => {
  const { id, cookie } = await scheduled()
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  const nine = { slots: [{ ...SENIN, startsAt: '09:00', endsAt: '11:00' }] }
  // Its jadwal can't change while cancelled (Pulihkan dulu)
  const refused = await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: nine })
  expect([refused.status, (await refused.json()).error.code]).toEqual([409, 'CLASS_CANCELLED'])
  expect((await meetings(id)).every((m) => m.startsAt === '08:00:00')).toBe(true)
  expect((await call(app, 'POST', `/api/class-offerings/${id}/restore`, { cookie })).status).toBe(200)
  expect(await meetings(id)).toHaveLength(27)
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: nine })).status).toBe(200)
  const rows = await meetings(id)
  expect(rows).toHaveLength(27)
  expect(rows.every((m) => m.startsAt === '09:00:00')).toBe(true)
})

// Reading meetings
const listOf = async (id: string, cookie: string) => (await (await call(app, 'GET', `/api/class-offerings/${id}/meetings`, { cookie })).json()).items as { id: string; date: string; number: number | null; changes: string[]; needsCheck: boolean; room: { name: string } | null; lecturers: { name: string }[] }[]

test('the meetings of a mata kuliah are numbered, skipping cancelled ones', async () => {
  const { id, cookie } = await scheduled()
  await db.update(classMeetings).set({ edited: true, cancelledReason: 'Nyepi' }).where(eq(classMeetings.date, '2027-08-09'))
  const items = await listOf(id, cookie)
  expect(items).toHaveLength(27)
  expect(items.slice(0, 3).map((m) => [m.date, m.number])).toEqual([['2027-08-02', 1], ['2027-08-09', null], ['2027-08-16', 2]])
  expect(items[0]).toMatchObject({ startsAt: '08:00', endsAt: '10:00', originalStartsAt: '08:00', lecturers: [{ name: 'Bu Sari' }], changes: [] })
  expect((await call(app, 'GET', `/api/class-offerings/${crypto.randomUUID()}/meetings`, { cookie })).status).toBe(404)
})

test('changes says what differs from the weekly jadwal, and perlu dicek ones come first', async () => {
  const { id, cookie } = await scheduled()
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  await db.update(classMeetings).set({ edited: true, roomId: lab.id }).where(eq(classMeetings.date, '2027-08-02'))
  await db.update(classMeetings).set({ edited: true, date: '2027-08-12', startsAt: '13:00', endsAt: '15:00' }).where(eq(classMeetings.date, '2027-08-09'))
  const m16 = firstRow(await db.select().from(classMeetings).where(eq(classMeetings.date, '2027-08-16')))
  await db.update(classMeetings).set({ edited: true }).where(eq(classMeetings.id, m16.id))
  await db.delete(meetingLecturers).where(eq(meetingLecturers.meetingId, m16.id))
  await db.insert(meetingLecturers).values({ meetingId: m16.id, userId: (await makeDosen({ name: 'Pak Andi' })).id })
  await db.update(classMeetings).set({ edited: true, needsCheck: true }).where(eq(classMeetings.date, '2028-01-31'))
  const items = await listOf(id, cookie)
  expect(items[0]).toMatchObject({ date: '2028-01-31', needsCheck: true })
  const byDate = (d: string) => items.find((m) => m.date === d)!
  expect(byDate('2027-08-02')).toMatchObject({ changes: ['ruang'], room: { name: 'Lab Kitchen' } })
  expect(byDate('2027-08-12').changes).toEqual(['tanggal', 'jam'])
  expect(byDate('2027-08-16')).toMatchObject({ changes: ['dosen'], lecturers: [{ name: 'Pak Andi' }] })
  expect(byDate('2027-08-23').changes).toEqual([])
})

test('the Kalender range lists every live mata kuliah meeting in the week, a moved one at both its dates', async () => {
  const a = await scheduled()
  const b = firstRow(await db.insert(classOfferings).values({ termId: a.term.id, cohortId: (await makeCohort({ intakeYear: 2027, label: 'B' })).id, courseId: (await makeCourse('MK102', 3)).id, semester: 1 }).returning())
  expect((await call(app, 'PUT', `/api/class-offerings/${b.id}/slots`, { cookie: a.cookie, json: { slots: [{ ...SENIN, startsAt: '10:00', endsAt: '12:00' }] } })).status).toBe(200)
  await db.update(classMeetings).set({ edited: true, date: '2027-08-12' }).where(and(eq(classMeetings.offeringId, a.id), eq(classMeetings.date, '2027-08-02')))
  const week = async (from: string, to: string) => (await (await call(app, 'GET', `/api/class-meetings?termId=${a.term.id}&from=${from}&to=${to}`, { cookie: a.cookie })).json()).items as { date: string; originalDate: string; offering: { id: string; course: { code: string }; cohort: { name: string } } }[]
  const second = await week('2027-08-09', '2027-08-15')
  expect(second.map((m) => [m.offering.course.code, m.date]).sort()).toEqual([['MK101', '2027-08-09'], ['MK101', '2027-08-12'], ['MK102', '2027-08-09']])
  const first = await week('2027-08-02', '2027-08-08')
  expect(first.map((m) => [m.offering.course.code, m.date, m.originalDate]).sort()).toEqual([['MK101', '2027-08-12', '2027-08-02'], ['MK102', '2027-08-02', '2027-08-02']])
  expect(defined(first[0]).offering.cohort.name).toMatch(/-27/)
  expect(defined(first[0]).offering.course).toHaveProperty('id')
})

// The Kalender builds only the asked weeks' meetings in full (load test 2026-12-17), so each must still read as the mata
// kuliah's own list has it: its number counts the meetings before the week, its absensi and changes are its own
test('a Kalender week shows each meeting as the mata kuliah\'s full list does: number, absensi and changes', async () => {
  const a = await scheduled()
  const s = await makeStudent({ nim: '27FBS2002', jurusan: 'FBS', level: 'd2' })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: a.id, termId: a.term.id, courseId: a.mk.id, source: 'generated' })
  const of = (date: string) => and(eq(classMeetings.offeringId, a.id), eq(classMeetings.date, date))
  await db.update(classMeetings).set({ edited: true, cancelledReason: 'Nyepi' }).where(of('2027-08-09'))
  await db.update(classMeetings).set({ edited: true, date: '2027-10-06' }).where(of('2027-09-27'))
  await db.insert(meetingAttendance).values({ meetingId: at(await meetings(a.id), '2027-10-04').id, studentProfileId: s.profileId, status: 'hadir' })
  // Mid-semester, so the meetings before today have their absensi counts
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-10-20T04:00:00Z'))
  try {
    const all = await listMeetings(db, a.id)
    const week = await meetingsBetween(db, a.term.id, '2027-09-27', '2027-10-10')
    expect(week.map((m) => m.date)).toEqual(['2027-10-04', '2027-10-06'])
    for (const { offering: _, ...m } of week) expect(m).toEqual(all.find((x) => x.id === m.id))
    expect(week.map((m) => [m.number, m.attendance])).toEqual([[8, { filled: 1, listed: 1 }], [9, { filled: 0, listed: 1 }]])
  } finally {
    vi.useRealTimers()
  }
})

test('a range longer than six weeks, or backwards, is refused', async () => {
  const { term, cookie } = await scheduled()
  expect((await call(app, 'GET', `/api/class-meetings?termId=${term.id}&from=2027-08-01&to=2027-09-12`, { cookie })).status).toBe(422)
  expect((await call(app, 'GET', `/api/class-meetings?termId=${term.id}&from=2027-08-09&to=2027-08-02`, { cookie })).status).toBe(422)
  expect((await call(app, 'GET', `/api/class-meetings?termId=${term.id}&from=2027-08-01&to=2027-09-11`, { cookie })).status).toBe(200)
})

// Changing one meeting
async function firstMeeting() {
  const s = await scheduled()
  const m = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, s.id), eq(classMeetings.date, '2027-08-09'))))
  const patch = (json: object) => call(app, 'PATCH', `/api/class-meetings/${m.id}`, { cookie: s.cookie, json: { date: '2027-08-09', startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [s.sari.id], ...json } })
  return { ...s, m, patch }
}

test('Ubah pertemuan changes date, time, room and dosen of one meeting only, and is audited', async () => {
  const { id, m, patch, cookie } = await firstMeeting()
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  const andi = await makeDosen({ name: 'Pak Andi' })
  const res = await patch({ date: '2027-08-12', startsAt: '13:00', endsAt: '15:00', roomId: lab.id, lecturerIds: [andi.id] })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: m.id, date: '2027-08-12', originalDate: '2027-08-09', startsAt: '13:00', room: { name: 'Lab Kitchen' }, lecturers: [{ name: 'Pak Andi' }], edited: true, changes: ['tanggal', 'jam', 'ruang', 'dosen'] })
  const others = (await listOf(id, cookie)).filter((x) => x.id !== m.id)
  expect(others.every((x) => x.changes.length === 0)).toBe(true)
  const log = firstRow([...(await ownerDb.execute(sql`select before, after from audit_logs where action = 'class_meeting.changed'`))] as { before: { date: string }; after: { date: string } }[])
  expect([log.before.date, log.after.date]).toEqual(['2027-08-09', '2027-08-12'])
})

test('Simpan on a meeting with nothing changed leaves it unedited, so a later dosen or jadwal change still reaches it', async () => {
  const { id, m, patch, cookie } = await firstMeeting()
  const res = await patch({})
  expect([res.status, (await res.json()).edited]).toEqual([200, false])
  expect(await ownerDb.execute(sql`select 1 from audit_logs where action = 'class_meeting.changed'`)).toHaveLength(0)
  const andi = await makeDosen({ name: 'Pak Andi' })
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [andi.id] } })).status).toBe(200)
  expect(await lecturersOf(m.id)).toEqual([andi.id])
})

test('Ubah pertemuan refuses a date outside the semester, bad times, an overlap, an unknown room or an inactive dosen', async () => {
  const { id, m, patch, cookie } = await firstMeeting()
  expect(await statusAndCode(await patch({ date: '2028-02-07' }))).toEqual([400, 'MEETING_DATE'])
  expect((await patch({ startsAt: '05:00' })).status).toBe(422)
  expect((await patch({ startsAt: '10:00', endsAt: '09:00' })).status).toBe(422)
  expect(await statusAndCode(await patch({ roomId: crypto.randomUUID() }))).toEqual([400, 'ROOM_NOT_FOUND'])
  const off = await makeDosen({ name: 'Pak Off' })
  await ownerDb.execute(sql`update users set is_active = false where id = ${off.id}`)
  expect(await statusAndCode(await patch({ lecturerIds: [off.id] }))).toEqual([400, 'NOT_A_LECTURER'])
  // Moved onto the next Monday's meeting of the same mata kuliah
  expect(await statusAndCode(await patch({ date: '2027-08-16', startsAt: '09:00', endsAt: '11:00' }))).toEqual([400, 'MEETING_OVERLAP'])
  expect((await call(app, 'PATCH', `/api/class-meetings/${crypto.randomUUID()}`, { cookie, json: { date: '2027-08-09', startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [] } })).status).toBe(404)
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  expect(await statusAndCode(await patch({ startsAt: '09:00', endsAt: '11:00' }))).toEqual([409, 'CLASS_CANCELLED'])
  void m
})

test('Ubah pertemuan from an outdated form is refused and changes nothing (SAK-48)', async () => {
  const { m, patch, sari, id, cookie } = await firstMeeting()
  const opened = { date: '2027-08-09', startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [sari.id], cancelledReason: null }
  // B sets a dosen pengganti while A's form is open
  const andi = await makeDosen({ name: 'Pak Andi' })
  expect((await patch({ lecturerIds: [andi.id], before: opened })).status).toBe(200)
  // A changes only the time: sending Bu Sari back would drop Pak Andi
  expect(await statusAndCode(await patch({ startsAt: '09:00', endsAt: '11:00', before: opened }))).toEqual([409, 'PERTEMUAN_BERUBAH'])
  expect((await listOf(id, cookie)).find((x) => x.id === m.id)).toMatchObject({ startsAt: '08:00', lecturers: [{ name: 'Pak Andi' }] })
  // From the meeting as it is now, in any dosen order; left out, no check
  expect((await patch({ startsAt: '09:00', endsAt: '11:00', lecturerIds: [andi.id], before: { ...opened, lecturerIds: [andi.id] } })).status).toBe(200)
  expect((await patch({ startsAt: '10:00', endsAt: '12:00', lecturerIds: [andi.id] })).status).toBe(200)
})

test('a meeting of a closed semester can\'t be changed', async () => {
  const { term, patch } = await firstMeeting()
  await ownerDb.execute(sql`update terms set closed_at = now(), is_active = false where id = ${term.id}`)
  expect(await statusAndCode(await patch({ startsAt: '09:00', endsAt: '11:00' }))).toEqual([409, 'TERM_CLOSED'])
})

test('Batalkan pertemuan needs a reason, keeps the meeting, and can be undone', async () => {
  const { id, m, cookie } = await firstMeeting()
  expect((await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: '  ' } })).status).toBe(422)
  const res = await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: ' Nyepi ' } })
  expect(await res.json()).toMatchObject({ cancelledReason: 'Nyepi', edited: true, number: null })
  expect((await listOf(id, cookie)).find((x) => x.date === '2027-08-16')!.number).toBe(2)
  const back = await call(app, 'POST', `/api/class-meetings/${m.id}/restore`, { cookie })
  expect(await back.json()).toMatchObject({ cancelledReason: null, number: 2 })
})

test('Kembalikan ke jadwal takes the weekly jadwal again, unless its weekday is gone', async () => {
  const { m, patch, cookie, id } = await firstMeeting()
  await patch({ date: '2027-08-12', startsAt: '13:00', endsAt: '15:00' })
  await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: 'Nyepi' } })
  const res = await call(app, 'POST', `/api/class-meetings/${m.id}/reset`, { cookie })
  expect(await res.json()).toMatchObject({ date: '2027-08-09', startsAt: '08:00', endsAt: '10:00', edited: false, cancelledReason: null, changes: [], paired: true })
  await patch({ startsAt: '13:00', endsAt: '15:00' })
  // The weekday leaves the weekly jadwal: the edited meeting is flagged, and can't go back to a jadwal that isn't there
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [{ ...SENIN, day: 3 }] } })).status).toBe(200)
  expect(await statusAndCode(await call(app, 'POST', `/api/class-meetings/${m.id}/reset`, { cookie }))).toEqual([409, 'MEETING_NO_ROW'])
  // Kept as an extra, it says it has no jadwal row, so the form doesn't offer Kembalikan ke jadwal (SAK-49)
  const kept = await patch({ startsAt: '13:00', endsAt: '15:00' })
  expect(await kept.json()).toMatchObject({ needsCheck: false, edited: true, paired: false })
  expect((await listOf(id, cookie)).find((x) => x.id === m.id)).toMatchObject({ paired: false })
})

test('Batal dibatalkan and Kembalikan ke jadwal refuse to put a meeting on top of another of the same class', async () => {
  const { m, patch, cookie, id, sari } = await firstMeeting()
  const next = (await meetings(id)).find((x) => x.date === '2027-08-16')!
  const moveNext = (json: object) => call(app, 'PATCH', `/api/class-meetings/${next.id}`, { cookie, json: { date: '2027-08-16', startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [sari.id], ...json } })
  // Batalkan frees the slot; the next week's meeting moves into it; Batal dibatalkan would make two at once
  await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: 'Nyepi' } })
  expect((await moveNext({ date: '2027-08-09', startsAt: '09:00', endsAt: '11:00' })).status).toBe(200)
  expect(await statusAndCode(await call(app, 'POST', `/api/class-meetings/${m.id}/restore`, { cookie }))).toEqual([400, 'MEETING_OVERLAP'])
  // Moved away and back on again, it can't go back to its jadwal slot while the other sits there
  expect((await patch({ date: '2027-08-12', startsAt: '13:00', endsAt: '15:00' })).status).toBe(200)
  expect(await statusAndCode(await call(app, 'POST', `/api/class-meetings/${m.id}/reset`, { cookie }))).toEqual([400, 'MEETING_OVERLAP'])
  expect((await moveNext({})).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-meetings/${m.id}/reset`, { cookie })).status).toBe(200)
})

test('a dosen pengganti on a meeting later today can\'t be switched off before it starts (audit 2026-12-09)', async () => {
  const { patch, m } = await firstMeeting()
  const andi = await makeDosen({ name: 'Pak Andi' })
  await patch({ lecturerIds: [andi.id] })
  await ownerDb.update(classMeetings).set({ date: witaDate(new Date()), startsAt: '23:58', endsAt: '23:59' }).where(eq(classMeetings.id, m.id))
  const off = await call(app, 'PATCH', `/api/users/${andi.id}`, { cookie: await cookieFor(app, 'admin_sistem'), json: { isActive: false } })
  expect([off.status, (await off.json()).error?.code]).toEqual([409, 'STILL_TEACHING'])
})

const remove = (cookie: string, id: string) => call(app, 'DELETE', `/api/class-meetings/${id}`, { cookie })

test('Hapus pertemuan takes any meeting without absensi off for good, cancelled ones too, and the numbers close up', async () => {
  const { id, m, cookie } = await firstMeeting()
  expect((await remove(cookie, m.id)).status).toBe(204)
  const next = at(await meetings(id), '2027-08-16')
  await call(app, 'POST', `/api/class-meetings/${next.id}/cancel`, { cookie, json: { reason: 'Nyepi' } })
  expect((await remove(cookie, next.id)).status).toBe(204)
  const list = await listOf(id, cookie)
  expect(list).toHaveLength(25)
  expect(list.slice(0, 2).map((x) => [x.date, x.number])).toEqual([['2027-08-02', 1], ['2027-08-23', 2]])
  expect(await statusAndCode(await remove(cookie, m.id))).toEqual([404, 'MEETING_NOT_FOUND'])
})

test('a deleted meeting stays deleted when the jadwal, its hour, the dosen or the semester dates are saved, and after Pulihkan', async () => {
  const { id, m, cookie, term } = await firstMeeting()
  expect((await remove(cookie, m.id)).status).toBe(204)
  const gone = async () => {
    const rows = await meetings(id)
    expect([rows.length, rows.some((x) => x.date === '2027-08-09')]).toEqual([26, false])
  }
  const slots = async (list: object[]) => expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: list } })).status).toBe(200)
  await slots([SENIN])
  await gone()
  await slots([{ ...SENIN, startsAt: '09:00', endsAt: '11:00' }])
  await gone()
  const andi = await makeDosen({ name: 'Pak Andi' })
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/lecturers`, { cookie, json: { userIds: [andi.id] } })).status).toBe(200)
  await gone()
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'POST', `/api/class-offerings/${id}/restore`, { cookie })).status).toBe(200)
  await gone()
  // Out of the semester's dates and back in
  const actor = { id: (await createUser({ roles: ['staf_akademik'] })).id, ip: null }
  await ownerDb.update(terms).set({ startsOn: '2027-08-15' }).where(eq(terms.id, term.id))
  await syncMeetings(db, id, actor)
  await ownerDb.update(terms).set({ startsOn: '2027-08-01' }).where(eq(terms.id, term.id))
  await syncMeetings(db, id, actor)
  await gone()
  // Another weekday is another meeting: that week gets one there
  await slots([{ ...SENIN, day: 3 }])
  expect((await meetings(id)).some((x) => x.date === '2027-08-11')).toBe(true)
})

test('a deleted past meeting stays deleted, and one moved to another date doesn\'t come back on its first date', async () => {
  const { id, m, patch, cookie, actor } = await firstMeeting()
  await patch({ date: '2027-08-12' })
  expect((await remove(cookie, m.id)).status).toBe(204)
  expect(await syncMeetings(db, id, actor, MID)).toEqual({ created: 0, updated: 0, removed: 0, flagged: 0 })
  expect((await meetings(id)).some((x) => ['2027-08-09', '2027-08-12'].includes(x.date))).toBe(false)
})

test('with two rows on a day, deleting one meeting leaves the other as it is, through a change of both hours', async () => {
  const { id, cookie } = await scheduled([SENIN, { ...SENIN, startsAt: '13:00', endsAt: '15:00' }])
  const day = async () => (await meetings(id)).filter((x) => x.date === '2027-08-09')
  const [morning, afternoon] = await day()
  expect((await remove(cookie, defined(morning).id)).status).toBe(204)
  await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [{ ...SENIN, startsAt: '09:00', endsAt: '11:00' }, { ...SENIN, startsAt: '14:00', endsAt: '16:00' }] } })
  expect((await day()).map((x) => [x.id, x.startsAt])).toEqual([[defined(afternoon).id, '14:00:00']])
  // Kembalikan ke jadwal and the list pair it with its own row, not the deleted one's
  await call(app, 'POST', `/api/class-meetings/${defined(afternoon).id}/cancel`, { cookie, json: { reason: 'Nyepi' } })
  expect(await (await call(app, 'POST', `/api/class-meetings/${defined(afternoon).id}/reset`, { cookie })).json()).toMatchObject({ startsAt: '14:00', paired: true })
})

test('a meeting the jadwal no longer has is deleted without a mark: its weekday back in the jadwal makes it again', async () => {
  const { id, m, patch, cookie } = await firstMeeting()
  await patch({ startsAt: '13:00', endsAt: '15:00' })
  const slots = (day: number) => call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [{ ...SENIN, day }] } })
  await slots(3)
  expect((await remove(cookie, m.id)).status).toBe(204)
  expect(await db.select().from(deletedMeetings)).toEqual([])
  await slots(1)
  expect(await meetings(id)).toHaveLength(27)
})

test('Hapus pertemuan refuses one with absensi, materi, metode or catatan, one of a closed semester, and anyone but Staf Akademik', async () => {
  const { id, m, cookie, term } = await firstMeeting()
  const kept = async (as: string, want: unknown[]) => {
    expect(await statusAndCode(await remove(as, m.id))).toEqual(want)
    expect(at(await meetings(id), '2027-08-09').id).toBe(m.id)
  }
  await kept(await cookieFor(app, 'admin_sistem'), [403, 'FORBIDDEN'])
  await db.update(classMeetings).set({ materi: 'Mise en place' }).where(eq(classMeetings.id, m.id))
  await kept(cookie, [409, 'MEETING_HAS_MATERI'])
  await db.update(classMeetings).set({ materi: null, metode: 'Praktik' }).where(eq(classMeetings.id, m.id))
  await kept(cookie, [409, 'MEETING_HAS_MATERI'])
  await db.update(classMeetings).set({ metode: null, catatan: 'Proyektor rusak' }).where(eq(classMeetings.id, m.id))
  await kept(cookie, [409, 'MEETING_HAS_MATERI'])
  await db.update(classMeetings).set({ catatan: null }).where(eq(classMeetings.id, m.id))
  const student = await makeStudent({ nim: '27FBS2001', jurusan: 'FBS', level: 'd2' })
  await db.insert(meetingAttendance).values({ meetingId: m.id, studentProfileId: student.profileId, status: 'hadir' })
  await kept(cookie, [409, 'MEETING_HAS_ATTENDANCE'])
  await db.delete(meetingAttendance).where(eq(meetingAttendance.meetingId, m.id))
  await ownerDb.execute(sql`update terms set closed_at = now(), is_active = false where id = ${term.id}`)
  await kept(cookie, [409, 'TERM_CLOSED'])
})

// Kamis 2027-08-12, a day the weekly jadwal (Senin) doesn't have
const KAMIS = { date: '2027-08-12', startsAt: '13:00', endsAt: '15:00', roomId: null }
async function withAdd(slots?: Parameters<typeof scheduled>[0]) {
  const s = await scheduled(slots)
  const add = (json: object = {}, as = s.cookie) => call(app, 'POST', `/api/class-offerings/${s.id}/meetings`, { cookie: as, json: { ...KAMIS, lecturerIds: [s.sari.id], ...json } })
  const save = async (list: object[]) => expect((await call(app, 'PUT', `/api/class-offerings/${s.id}/slots`, { cookie: s.cookie, json: { slots: list } })).status).toBe(200)
  return { ...s, add, save }
}

test('Tambah pertemuan adds one meeting outside the weekly jadwal, numbered by date and audited, and a jadwal save keeps it', async () => {
  const { id, add, save, cookie, sari } = await withAdd()
  const res = await add()
  expect(res.status).toBe(201)
  const made = await res.json()
  expect(made).toMatchObject({ ...{ date: '2027-08-12', startsAt: '13:00', endsAt: '15:00' }, number: 3, paired: false, needsCheck: false, changes: [], lecturers: [{ id: sari.id, name: 'Bu Sari' }] })
  expect(firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_meeting.added')))).toMatchObject({ entityId: made.id })
  await save([{ ...SENIN, day: 3 }])
  expect((await listOf(id, cookie)).find((x) => x.id === made.id)).toMatchObject({ date: '2027-08-12', needsCheck: false })
  // Deleted again, it leaves no mark
  expect((await remove(cookie, made.id)).status).toBe(204)
  expect(await db.select().from(deletedMeetings)).toEqual([])
})

test('Tambah pertemuan refuses a time this class already meets, a date outside the semester, an unknown room or dosen, a closed semester and other roles', async () => {
  const { id, add, cookie, term } = await withAdd()
  const code = async (json: object, as?: string) => statusAndCode(await add(json, as))
  expect(await code({ date: '2027-08-09', startsAt: '09:00', endsAt: '11:00' })).toEqual([400, 'MEETING_OVERLAP'])
  expect(await code({ date: '2028-02-01' })).toEqual([400, 'MEETING_DATE'])
  expect(await code({ roomId: crypto.randomUUID() })).toEqual([400, 'ROOM_NOT_FOUND'])
  const off = firstRow(await db.insert(rooms).values({ name: 'Lab Lama', isActive: false }).returning())
  expect(await code({ roomId: off.id })).toEqual([400, 'ROOM_INACTIVE'])
  expect(await code({ lecturerIds: [crypto.randomUUID()] })).toEqual([400, 'NOT_A_LECTURER'])
  expect((await add({ endsAt: '12:00' })).status).toBe(422)
  expect(await code({}, await cookieFor(app, 'admin_sistem'))).toEqual([403, 'FORBIDDEN'])
  expect((await call(app, 'POST', `/api/class-offerings/${crypto.randomUUID()}/meetings`, { cookie, json: { ...KAMIS, lecturerIds: [] } })).status).toBe(404)
  await ownerDb.execute(sql`update terms set closed_at = now(), is_active = false where id = ${term.id}`)
  expect(await code({})).toEqual([409, 'TERM_CLOSED'])
  expect(await meetings(id)).toHaveLength(27)
})

test('an extra meeting earlier on a jadwal day doesn\'t take the regular one\'s row when the jadwal\'s hour changes', async () => {
  const { id, add, save } = await withAdd()
  const regular = at(await meetings(id), '2027-08-09')
  const extra = await (await add({ date: '2027-08-09', startsAt: '06:00', endsAt: '07:30' })).json()
  await save([{ ...SENIN, startsAt: '10:00', endsAt: '12:00' }])
  expect((await meetings(id)).filter((x) => x.date === '2027-08-09').map((x) => [x.id, x.startsAt])).toEqual([[extra.id, '06:00:00'], [regular.id, '10:00:00']])
})

test('an extra meeting already held doesn\'t keep a jadwal set later from making its past weeks', async () => {
  const { id, add, actor } = await withAdd([])
  expect((await add()).status).toBe(201)
  await db.insert(offeringSlots).values({ offeringId: id, ...SENIN })
  expect(await syncMeetings(db, id, actor, MID)).toMatchObject({ created: 27, flagged: 0 })
})

test('adding a meeting at the time of a deleted one brings the week back as the jadwal\'s own', async () => {
  const { id, add, save, cookie } = await withAdd()
  expect((await remove(cookie, at(await meetings(id), '2027-08-09').id)).status).toBe(204)
  const back = await (await add({ date: '2027-08-09', startsAt: '08:00', endsAt: '10:00' })).json()
  expect(back).toMatchObject({ paired: true, number: 2 })
  expect(await db.select().from(deletedMeetings)).toEqual([])
  await save([SENIN])
  expect(await meetings(id)).toHaveLength(27)
})

test('a dosen pengganti on a meeting to come can\'t be switched off until replaced; Pulihkan drops one switched off meanwhile', async () => {
  const { id, patch, cookie, m } = await firstMeeting()
  const andi = await makeDosen({ name: 'Pak Andi' })
  await patch({ lecturerIds: [andi.id] })
  const admin = await cookieFor(app, 'admin_sistem')
  const off = await call(app, 'PATCH', `/api/users/${andi.id}`, { cookie: admin, json: { isActive: false } })
  expect((await off.json()).error).toMatchObject({ code: 'STILL_TEACHING', details: { classes: ['MK101 Mata Kuliah MK101 (FBS2-27A)'] } })
  // While the mata kuliah is cancelled the rule doesn't hold it; Pulihkan then takes him off the meeting
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/users/${andi.id}`, { cookie: admin, json: { isActive: false } })).status).toBe(200)
  const back = await (await call(app, 'POST', `/api/class-offerings/${id}/restore`, { cookie })).json()
  expect(back.droppedLecturers).toEqual(['Pak Andi'])
  expect(await lecturersOf(m.id)).toEqual([])
  const log = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'class_offering.restored')))
  expect(log.after).toMatchObject({ meetingLecturersDropped: ['Pak Andi'] })
})

test('a room used by a meeting can\'t be deleted', async () => {
  const { patch, cookie } = await firstMeeting()
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  await patch({ roomId: lab.id })
  expect(await statusAndCode(await call(app, 'DELETE', `/api/rooms/${lab.id}`, { cookie }))).toEqual([409, 'ROOM_IN_USE'])
})

// Final review fixes
test('two weekly rows on one day pair by their own time: removing one keeps the other\'s meetings', async () => {
  const { id, actor } = await scheduled([SENIN, { ...SENIN, startsAt: '13:00', endsAt: '15:00' }])
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  await db.update(classMeetings).set({ edited: true, roomId: lab.id }).where(and(eq(classMeetings.offeringId, id), eq(classMeetings.date, '2027-11-01'), eq(classMeetings.originalStartsAt, '08:00')))
  await db.delete(offeringSlots).where(and(eq(offeringSlots.offeringId, id), eq(offeringSlots.startsAt, '08:00')))
  await syncMeetings(db, id, actor, MID)
  const day = (await meetings(id)).filter((m) => m.date === '2027-11-01')
  expect(day.map((m) => [m.originalStartsAt, m.edited, m.needsCheck]).sort()).toEqual([['08:00:00', true, true], ['13:00:00', false, false]])
})

test('a meeting saved with Ubah after it was flagged stays as an extra meeting: the next save doesn\'t flag it again', async () => {
  const { id, cookie } = await scheduled()
  const m = firstRow(await db.select().from(classMeetings).where(and(eq(classMeetings.offeringId, id), eq(classMeetings.date, '2027-11-01'))))
  await db.update(classMeetings).set({ edited: true }).where(eq(classMeetings.id, m.id))
  const rabu = { slots: [{ ...SENIN, day: 3 }] }
  await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: rabu })
  expect(defined((await db.select().from(classMeetings).where(eq(classMeetings.id, m.id)))[0]).needsCheck).toBe(true)
  expect((await call(app, 'PATCH', `/api/class-meetings/${m.id}`, { cookie, json: { date: '2027-11-01', startsAt: '08:00', endsAt: '10:00', roomId: null, lecturerIds: [] } })).status).toBe(200)
  await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: rabu })
  expect(defined((await db.select().from(classMeetings).where(eq(classMeetings.id, m.id)))[0]).needsCheck).toBe(false)
})

test('a weekly row added mid-semester gets its past weeks, the way Siapkan semester saves one block at a time', async () => {
  const o = await offering()
  const actor = { id: null, ip: null }
  await db.insert(offeringSlots).values({ offeringId: o.id, ...SENIN })
  await syncMeetings(db, o.id, actor, MID)
  await db.insert(offeringSlots).values({ offeringId: o.id, ...SENIN, day: 3 })
  await syncMeetings(db, o.id, actor, MID)
  expect(await meetings(o.id)).toHaveLength(27 + 26)
})

// SAK-114 (production, 2026-12-24): BAR I was split after its semester ended, and each past Monday got a second meeting inside the first
test('splitting a weekly row adds no meeting on top of one that stays: past ones keep their time, future ones split', async () => {
  const { id, actor } = await scheduled([{ ...SENIN, startsAt: '09:00', endsAt: '12:30' }])
  await db.update(classMeetings).set({ edited: true }).where(and(eq(classMeetings.offeringId, id), eq(classMeetings.date, '2027-11-01')))
  await db.update(classMeetings).set({ edited: true, cancelledReason: 'Nyepi' }).where(and(eq(classMeetings.offeringId, id), eq(classMeetings.date, '2027-11-08')))
  await db.update(offeringSlots).set({ endsAt: '10:30' }).where(eq(offeringSlots.offeringId, id))
  await db.insert(offeringSlots).values({ offeringId: id, ...SENIN, startsAt: '11:00', endsAt: '12:30' })
  await syncMeetings(db, id, actor, MID)
  const times = async (date: string) => (await meetings(id)).filter((m) => m.date === date).map((m) => `${m.startsAt.slice(0, 5)}-${m.endsAt.slice(0, 5)}`)
  expect(await times('2027-08-02')).toEqual(['09:00-12:30'])
  expect(await times('2027-11-01')).toEqual(['09:00-12:30'])
  // A cancelled meeting takes no time, so the other row's meeting that day is made
  expect(await times('2027-11-08')).toEqual(['09:00-12:30', '11:00-12:30'])
  expect(await times('2027-11-15')).toEqual(['09:00-10:30', '11:00-12:30'])
  // Once staff shorten a past one by hand, the next save has room for its second meeting
  await db.update(classMeetings).set({ edited: true, endsAt: '10:30' }).where(and(eq(classMeetings.offeringId, id), eq(classMeetings.date, '2027-08-02')))
  await syncMeetings(db, id, actor, MID)
  expect(await times('2027-08-02')).toEqual(['09:00-10:30', '11:00-12:30'])
})

test('moving a cancelled meeting to another date makes it up: it is on again, numbered, and remembers why the first date was cancelled', async () => {
  const { m, patch, cookie } = await firstMeeting()
  await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: 'Nyepi' } })
  const res = await patch({ date: '2027-08-12' })
  expect(await res.json()).toMatchObject({ date: '2027-08-12', cancelledReason: null, makeUpReason: 'Nyepi', number: 2, changes: ['tanggal'] })
})

test('a past meeting keeps the dosen who taught it when corrected, even after that dosen was switched off', async () => {
  const { m, patch, sari } = await firstMeeting()
  await ownerDb.execute(sql`update users set is_active = false where id = ${sari.id}`)
  const lab = firstRow(await db.insert(rooms).values({ name: 'Lab Kitchen' }).returning())
  expect((await patch({ roomId: lab.id })).status).toBe(200)
  expect(await lecturersOf(m.id)).toEqual([sari.id])
})

test('a past unedited meeting keeps no labels after the weekly jadwal or the dosen changes mid-semester', async () => {
  const { id, actor, cookie } = await scheduled()
  await db.update(offeringSlots).set({ startsAt: '09:00', endsAt: '11:00' }).where(eq(offeringSlots.offeringId, id))
  await db.update(offeringLecturers).set({ userId: (await makeDosen({ name: 'Pak Andi' })).id }).where(eq(offeringLecturers.offeringId, id))
  await syncMeetings(db, id, actor, MID)
  const items = await listOf(id, cookie)
  expect(items.find((m) => m.date === '2027-08-02')!.changes).toEqual([])
})

// SAK-74: an earlier end can't leave a meeting already held, or one with absensi, outside the semester, where it could be
// neither changed nor deleted. The start's twin rule.
test('the semester end can not move before a meeting that has absensi', async () => {
  const { id, term, cookie } = await scheduled()
  const s = await makeStudent({ nim: '27FBS2001', jurusan: 'FBS', level: 'd2' })
  const later = (await meetings(id)).find((m) => m.date === '2028-01-10')!
  await db.insert(meetingAttendance).values({ meetingId: later.id, studentProfileId: s.profileId, status: 'hadir' })
  const early = await call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: '2027-08-01', endsOn: '2027-12-31' } })
  expect([early.status, (await early.json()).error]).toEqual([400, { code: 'TERM_STARTED', message: 'Sudah ada absensi pertemuan 10 Jan 2028, jadi tanggal selesai semester paling awal hari itu.' }])
  expect((await call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: '2027-08-01', endsOn: '2028-01-10' } })).status).toBe(200)
})

test('a running semester end can not move before a meeting already gone by, until that meeting is cancelled', async () => {
  const cookie = await cookieFor(app)
  const { id, term } = await offering()
  const parts = witaDate(new Date()).split('-').map(Number)
  const y = defined(parts[0], 'year')
  const mo = defined(parts[1], 'month')
  const d = defined(parts[2], 'day')
  const day = (n: number) => new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10)
  await db.update(terms).set({ academicYear: Number(day(-30).slice(0, 4)), startsOn: day(-30), endsOn: day(120) }).where(eq(terms.id, term.id))
  expect((await call(app, 'PUT', `/api/class-offerings/${id}/slots`, { cookie, json: { slots: [{ ...SENIN, day: weekdayOf(day(-3)) }] } })).status).toBe(200)
  const move = () => call(app, 'PATCH', `/api/terms/${term.id}`, { cookie, json: { startsOn: day(-30), endsOn: day(-5) } })
  const early = await move()
  const error = (await early.json()).error
  expect([early.status, error?.code]).toEqual([400, 'TERM_STARTED'])
  expect(error.message).toMatch(/^Pertemuan .* sudah lewat, jadi tanggal selesai semester paling awal hari itu\. Batalkan dulu pertemuan yang tidak jadi diadakan\.$/)
  for (const m of (await meetings(id)).filter((x) => x.date > day(-5) && x.date <= day(0))) await call(app, 'POST', `/api/class-meetings/${m.id}/cancel`, { cookie, json: { reason: 'Tidak jadi' } })
  expect((await move()).status).toBe(200)
})

// SAK-81: Pulihkan holds a meeting later today that hasn't started as still to come, as the switch-off check does
test('Pulihkan drops a switched-off dosen pengganti from a meeting later today that has not started', async () => {
  const { id, patch, cookie, m } = await firstMeeting()
  const andi = await makeDosen({ name: 'Pak Andi' })
  await patch({ lecturerIds: [andi.id] })
  await ownerDb.update(classMeetings).set({ date: witaDate(new Date()), startsAt: '23:58', endsAt: '23:59' }).where(eq(classMeetings.id, m.id))
  expect((await call(app, 'POST', `/api/class-offerings/${id}/cancel`, { cookie })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/users/${andi.id}`, { cookie: await cookieFor(app, 'admin_sistem'), json: { isActive: false } })).status).toBe(200)
  const back = await (await call(app, 'POST', `/api/class-offerings/${id}/restore`, { cookie })).json()
  expect([back.droppedLecturers, await lecturersOf(m.id)]).toEqual([['Pak Andi'], []])
})
