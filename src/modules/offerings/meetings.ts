import { z } from '@hono/zod-openapi'
import { IsoDay } from '../../lib/openapi.ts'
import { and, asc, between, eq, exists, gt, inArray, isNull, lt, ne, notExists, or } from 'drizzle-orm'
import { db } from '../../db/client.ts'
import { classRowsShared } from '../../db/locks.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate, witaTime } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { userRoles, users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { rooms } from '../rooms/schema.ts'
import { roomInactive } from '../rooms/service.ts'
import { terms } from '../terms/schema.ts'
import { assertTermOpen } from '../terms/service.ts'
import { continuedSpansSql } from '../students/classes.ts'
import { classMeetings, classOfferings, deletedMeetings, enrollments, meetingAttendance, meetingLecturers, offeringLecturers, offeringSlots } from './schema.ts'
import { firstRow } from '../../lib/rows.ts'

// Pertemuan: every weekly jadwal row becomes one meeting per week of the semester.
// A meeting's original date and time (where the weekly jadwal put it) are its identity; Staf Akademik's edits never move them.

export const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
export const offeringNotFound = () => new AppError(404, 'CLASS_OFFERING_NOT_FOUND', 'Kelas kuliah tidak ditemukan')
export const classCancelled = () => new AppError(409, 'CLASS_CANCELLED', 'Kelas kuliah ini sudah dibatalkan. Pulihkan dulu bila ingin mengubahnya.')

/**
 * Locks a class to change it, after classRowsShared: it must exist, its semester be open and it not be cancelled. `share`
 * where the change adds to the class (a student) and leaves the row itself alone, so two adds don't wait on each other.
 */
export async function lockOpenClass(tx: DbOrTx, id: string, mode: 'update' | 'share' = 'update') {
  const [c] = await tx.select({ termId: classOfferings.termId, courseId: classOfferings.courseId, cohortId: classOfferings.cohortId, cancelledAt: classOfferings.cancelledAt }).from(classOfferings).where(eq(classOfferings.id, id)).for(mode)
  if (!c) throw offeringNotFound()
  await assertTermOpen(tx, c.termId)
  if (c.cancelledAt) throw classCancelled()
  return c
}
const meetingNotFound = () => new AppError(404, 'MEETING_NOT_FOUND', 'Pertemuan tidak ditemukan')
const hasAttendanceError = () => new AppError(409, 'MEETING_HAS_ATTENDANCE', 'Pertemuan ini sudah ada absensinya. Kosongkan absensinya dulu.')
const hasAttendance = async (tx: DbOrTx, meetingId: string) =>
  (await tx.select({ id: meetingAttendance.meetingId }).from(meetingAttendance).where(eq(meetingAttendance.meetingId, meetingId)).limit(1)).length > 0

/**
 * Whether a mata kuliah's student is on a meeting's list (absensi): a row made by Buat kelas kuliah counts from the
 * semester's start (those students were in from the start, even when the rows were made later); a row added later from
 * its WITA day; leaving from left_at's day, except on the days a later program sat in the class on the row (continuedSpans,
 * students/classes.ts continuedSpansSql). A student already given a status is listed whatever this says.
 */
export const listedOn = (r: { source: string; createdAt: Date; leftAt: Date | null; continuedSpans?: [string, string | null][] | null }, date: string, termStartsOn: string | null) =>
  (r.source === 'generated' && termStartsOn ? termStartsOn : witaDate(r.createdAt)) <= date
  && (!r.leftAt || witaDate(r.leftAt) > date || !!r.continuedSpans?.some(([from, to]) => from <= date && (to === null || date < to)))

/**
 * Every id is an active dosen; share-locked so switching one off waits for this write (and then sees it). Locked first and
 * checked in a second statement, as assertLecturer: a lock that waited on Atur peran then reads the roles it left (SAK-58)
 */
export async function assertActiveLecturers(tx: DbOrTx, userIds: string[]): Promise<void> {
  if (!userIds.length) return
  await tx.select({ id: users.id }).from(users).where(inArray(users.id, userIds)).orderBy(asc(users.id)).for('share')
  const ok = await tx.select({ id: users.id }).from(users)
    .where(and(inArray(users.id, userIds), eq(users.isActive, true), exists(tx.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen'))))))
  if (ok.length !== new Set(userIds).size) throw new AppError(400, 'NOT_A_LECTURER', 'Ada dosen pengampu yang dipilih yang bukan dosen aktif. Muat ulang daftar dosen, lalu pilih lagi.')
}

type WeekRow = { day: number; startsAt: string; endsAt: string; roomId: string | null }
type ExpectedMeeting = { originalDate: string; originalStartsAt: string; startsAt: string; endsAt: string; roomId: string | null }
type SyncResult = { created: number; updated: number; removed: number; flagged: number }

const hhmm = (t: string) => t.slice(0, 5)
const DAY_MS = 24 * 60 * 60 * 1000
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
// ISO weekday, Senin 1 to Minggu 7, as offering_slots.day
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7

/** Every date from startsOn to endsOn (both inclusive) that falls on a row's day, ordered by date then start. */
export function expectedMeetings(rows: WeekRow[], startsOn: string, endsOn: string): ExpectedMeeting[] {
  const out: ExpectedMeeting[] = []
  for (const r of rows) {
    for (let d = addDays(startsOn, (r.day - weekday(startsOn) + 7) % 7); d <= endsOn; d = addDays(d, 7)) {
      out.push({ originalDate: d, originalStartsAt: hhmm(r.startsAt), startsAt: hhmm(r.startsAt), endsAt: hhmm(r.endsAt), roomId: r.roomId })
    }
  }
  return out.sort((a, b) => a.originalDate.localeCompare(b.originalDate) || a.originalStartsAt.localeCompare(b.originalStartsAt))
}

type MeetingRow = typeof classMeetings.$inferSelect
type Origin = Pick<MeetingRow, 'originalDate' | 'originalStartsAt'> & { keptExtra?: boolean }

/**
 * Pair a mata kuliah's meetings with what its weekly jadwal expects: by original date, and within one date by time order.
 * Saving the weekly jadwal replaces its rows, so rows have no lasting identity; a weekday is what ties a meeting to it.
 * A deleted meeting takes its row too, and that pair is left out: the week isn't made again, and no other meeting gets it.
 * An extra meeting comes after the day's others, so it takes a row only when none of them does.
 */
function pairMeetings<M extends Origin>(expected: ExpectedMeeting[], meetings: M[], deleted: Origin[]) {
  const existing: (M | Origin)[] = [...meetings, ...deleted]
  const gone = new Set<M | Origin>(deleted)
  const dates = [...new Set([...expected.map((e) => e.originalDate), ...existing.map((m) => m.originalDate)])].sort()
  const pairs: { e?: ExpectedMeeting; m?: M | Origin }[] = []
  for (const d of dates) {
    // Same time first (two rows on one day each keep their own meetings), then what's left in time order
    const es = expected.filter((e) => e.originalDate === d)
    const ms = existing.filter((m) => m.originalDate === d).sort((a, b) => Number(!!a.keptExtra) - Number(!!b.keptExtra) || a.originalStartsAt.localeCompare(b.originalStartsAt))
    const exact = es.map((e) => ms.find((m) => hhmm(m.originalStartsAt) === e.originalStartsAt))
    for (let i = 0; i < es.length; i++) if (exact[i] && exact.indexOf(exact[i]) !== i) exact[i] = undefined
    const restE = es.filter((_, i) => !exact[i])
    const restM = ms.filter((m) => !exact.includes(m))
    es.forEach((e, i) => exact[i] && pairs.push({ e, m: exact[i] }))
    for (let i = 0; i < Math.max(restE.length, restM.length); i++) pairs.push({ e: restE[i], m: restM[i] })
  }
  return pairs.filter((p): p is { e?: ExpectedMeeting; m?: M } => !p.m || !gone.has(p.m))
}

const deletedOf = (tx: DbOrTx, offeringIds: string[]) => tx.select().from(deletedMeetings).where(inArray(deletedMeetings.offeringId, offeringIds))

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x))

/**
 * Make a mata kuliah's meetings match its weekly jadwal, its semester's dates and its dosen. Past meetings (date on or
 * before today, WITA), edited ones and cancelled ones are never changed; an edited one that no longer pairs is flagged
 * needsCheck instead of removed; today's meeting counts as past once its start time (WITA `time`) has come or its absensi
 * is filled. Past weeks are created
 * for a row the jadwal gains (a jadwal set late still starts at week 1), but not when a row moved, leaving a past meeting
 * of the old day unpaired: those weeks already happened. None is created on top of a live meeting of the class that stays,
 * such as a past one longer than the row it now pairs with (a row split in two after its weeks were held, SAK-114), nor in
 * a week whose meeting was deleted.
 * `previousDosen`: the mata kuliah's dosen before this change, given when its dosen changed. An edited or cancelled
 * meeting not held yet whose dosen are exactly those takes the new ones; its own dosen pengganti stays (SAK-88).
 * Callers hold the class_offerings row lock and have checked the term is open.
 */
export async function syncMeetings(tx: DbOrTx, offeringId: string, actor: Actor, today = witaDate(new Date()), time = witaTime(new Date()), previousDosen?: string[]): Promise<SyncResult> {
  const result: SyncResult = { created: 0, updated: 0, removed: 0, flagged: 0 }
  const [o] = await tx.select({ cancelledAt: classOfferings.cancelledAt, startsOn: terms.startsOn, endsOn: terms.endsOn })
    .from(classOfferings).innerJoin(terms, eq(terms.id, classOfferings.termId)).where(eq(classOfferings.id, offeringId))
  // A cancelled mata kuliah keeps its meetings as they were; Pulihkan syncs them
  if (!o || o.cancelledAt) return result
  const rows = await tx.select().from(offeringSlots).where(eq(offeringSlots.offeringId, offeringId)).orderBy(asc(offeringSlots.day), asc(offeringSlots.startsAt))
  const expected = o.startsOn && o.endsOn ? expectedMeetings(rows, o.startsOn, o.endsOn) : []
  const dosen = (await tx.select({ userId: offeringLecturers.userId }).from(offeringLecturers).where(eq(offeringLecturers.offeringId, offeringId))).map((r) => r.userId)
  const existing = await tx.select().from(classMeetings).where(eq(classMeetings.offeringId, offeringId)).orderBy(asc(classMeetings.originalDate), asc(classMeetings.originalStartsAt), asc(classMeetings.id))
  const taught = existing.length ? await tx.select().from(meetingLecturers).where(inArray(meetingLecturers.meetingId, existing.map((m) => m.id))) : []
  const dosenOf = (id: string) => taught.filter((t) => t.meetingId === id).map((t) => t.userId)
  const own = (m: MeetingRow) => m.edited || m.cancelledReason !== null

  const toCreate: ExpectedMeeting[] = []
  const toRemove: string[] = []
  const pairs = pairMeetings(expected, existing, await deletedOf(tx, [offeringId]))
  // Today's meeting is still to come until it starts (or its absensi is filled early): a morning change reaches the
  // afternoon class, moving it, removing it (SAK-25) or creating it (SAK-46), but one that has begun keeps the dosen who
  // teaches it, who fills its absensi later
  const heldOf = new Map<string, boolean>()
  for (const { m } of pairs) if (m) heldOf.set(m.id, hasStarted(m, today, time) || (m.date === today && (await hasAttendance(tx, m.id))))
  // A dosen change reaches an edited or cancelled meeting to come that was still the old dosen's: its edit was the room,
  // time or date, not the dosen (SAK-88). One with a dosen pengganti, or already held, keeps its own
  if (previousDosen && !sameSet(previousDosen, dosen)) {
    for (const m of existing) {
      if (!own(m) || heldOf.get(m.id) || !sameSet(dosenOf(m.id), previousDosen)) continue
      await tx.delete(meetingLecturers).where(eq(meetingLecturers.meetingId, m.id))
      if (dosen.length) await tx.insert(meetingLecturers).values(dosen.map((userId) => ({ meetingId: m.id, userId })))
      result.updated++
    }
  }
  // Past weeks are created for a row the jadwal gained (a jadwal set late, or Siapkan semester's one block per save), not
  // for a row it moved: a move leaves the old day's held meetings unpaired, and those weeks already happened. An extra
  // meeting never had a row
  const movedAway = pairs.some((p) => p.m && !p.e && !p.m.keptExtra && heldOf.get(p.m.id))
  for (const { e, m } of pairs) {
    if (m && e) {
      const held = heldOf.get(m.id)!
      if (held || own(m)) {
        if (m.needsCheck) {
          await tx.update(classMeetings).set({ needsCheck: false, updatedAt: new Date() }).where(eq(classMeetings.id, m.id))
          result.updated++
        }
        // A past meeting that never had a dosen (the jadwal was saved before the dosen) gets the mata kuliah's, so they can
        // fill its absensi; one that had a dosen keeps who taught it
        if (held && !own(m) && !dosenOf(m.id).length && dosen.length) {
          await tx.insert(meetingLecturers).values(dosen.map((userId) => ({ meetingId: m.id, userId })))
          result.updated++
        }
        continue
      }
      const same = m.date === e.originalDate && hhmm(m.originalStartsAt) === e.originalStartsAt && hhmm(m.startsAt) === e.startsAt && hhmm(m.endsAt) === e.endsAt && m.roomId === e.roomId
      const sameDosen = sameSet(dosenOf(m.id), dosen)
      if (same && sameDosen && !m.needsCheck) continue
      if (!same || m.needsCheck) {
        await tx.update(classMeetings).set({ originalStartsAt: e.originalStartsAt, date: e.originalDate, startsAt: e.startsAt, endsAt: e.endsAt, roomId: e.roomId, needsCheck: false, updatedAt: new Date() }).where(eq(classMeetings.id, m.id))
      }
      if (!sameDosen) {
        await tx.delete(meetingLecturers).where(eq(meetingLecturers.meetingId, m.id))
        if (dosen.length) await tx.insert(meetingLecturers).values(dosen.map((userId) => ({ meetingId: m.id, userId })))
      }
      result.updated++
    } else if (m) {
      if (own(m)) {
        if (!m.needsCheck && !m.keptExtra) {
          await tx.update(classMeetings).set({ needsCheck: true, updatedAt: new Date() }).where(eq(classMeetings.id, m.id))
          result.flagged++
        }
      } else if (!heldOf.get(m.id)) toRemove.push(m.id)
    } else if (e && (!movedAway || !hasStarted({ date: e.originalDate, startsAt: e.startsAt }, today, time))) toCreate.push(e)
  }
  if (toRemove.length) {
    await tx.delete(classMeetings).where(inArray(classMeetings.id, toRemove))
    result.removed = toRemove.length
  }
  // Read after the changes above, so a meeting to come that was just shortened leaves its time free
  const live = toCreate.length
    ? await tx.select({ date: classMeetings.date, startsAt: classMeetings.startsAt, endsAt: classMeetings.endsAt }).from(classMeetings)
      .where(and(eq(classMeetings.offeringId, offeringId), isNull(classMeetings.cancelledReason)))
    : []
  const free = toCreate.filter((e) => !live.some((m) => m.date === e.originalDate && hhmm(m.startsAt) < e.endsAt && e.startsAt < hhmm(m.endsAt)))
  if (free.length) {
    const made = await tx.insert(classMeetings).values(free.map((e) => ({ offeringId, ...e, date: e.originalDate }))).returning({ id: classMeetings.id })
    if (dosen.length) await tx.insert(meetingLecturers).values(made.flatMap((m) => dosen.map((userId) => ({ meetingId: m.id, userId }))))
    result.created = made.length
  }
  if (result.created || result.updated || result.removed || result.flagged) {
    await recordAudit({ actorId: actor.id, action: 'class_offering.meetings_synced', entityType: 'class_offering', entityId: offeringId, after: result, ip: actor.ip }, tx)
  }
  return result
}

// What differs from the weekly jadwal: tanggal (moved), jam, ruang (against the weekly row it pairs with, if any), dosen
// (against the mata kuliah's dosen)
export const MEETING_CHANGES = ['tanggal', 'jam', 'ruang', 'dosen'] as const
export const Meeting = z.object({
  id: z.string(),
  offeringId: z.string(),
  // Pertemuan ke-N among the mata kuliah's meetings that aren't cancelled, in date order; null when cancelled
  number: z.number().int().nullable(),
  originalDate: IsoDay,
  originalStartsAt: z.string(),
  date: IsoDay,
  startsAt: z.string(),
  endsAt: z.string(),
  room: z.object({ id: z.string(), name: z.string() }).nullable(),
  lecturers: z.array(z.object({ id: z.string(), name: z.string() })),
  edited: z.boolean(),
  cancelledReason: z.string().nullable(),
  needsCheck: z.boolean(),
  // A weekly jadwal row pairs with it, so Kembalikan ke jadwal can work; false for one kept as an extra (SAK-49)
  paired: z.boolean(),
  // A make-up of a cancelled date: why that date was cancelled
  makeUpReason: z.string().nullable(),
  changes: z.array(z.enum(MEETING_CHANGES)),
  // Absensi so far: students given a status of those on its list; null for a meeting not held yet or cancelled
  attendance: z.object({ filled: z.number().int(), listed: z.number().int() }).nullable(),
}).openapi('Meeting')
export type Meeting = z.infer<typeof Meeting>

export const WeekMeeting = Meeting.extend({
  offering: z.object({ id: z.string(), course: z.object({ id: z.string(), code: z.string(), name: z.string() }), cohort: z.object({ id: z.string(), name: z.string() }) }),
}).openapi('WeekMeeting')
export type WeekMeeting = z.infer<typeof WeekMeeting>

// Rows by a key, each group in the rows' order: a term's meetings are read per class and per meeting, and a filter over
// every row for each took 300 ms of the Overview and the Kalender (endpoint timings, 2026-12-17)
function grouped<T>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const r of rows) {
    const k = key(r)
    const list = out.get(k)
    if (list) list.push(r)
    else out.set(k, [r])
  }
  return out
}

/**
 * Every meeting of these mata kuliah as staff read it, per mata kuliah, ordered by date and time. With `range`, only the
 * meetings dated or first dated in it (from and to inclusive), numbered among all of the class's: the Kalender asks for a
 * week, and building every meeting of the term held the event loop 50 ms a view (load test 2026-12-17).
 */
export async function meetingViews(tx: DbOrTx, offeringIds: string[], range?: { from: string; to: string }): Promise<Map<string, Meeting[]>> {
  const out = new Map<string, Meeting[]>(offeringIds.map((id) => [id, []]))
  if (!offeringIds.length) return out
  const [offerings, slots, dosen, rows, enrolled] = await Promise.all([
    tx.select({ id: classOfferings.id, startsOn: terms.startsOn, endsOn: terms.endsOn }).from(classOfferings).innerJoin(terms, eq(terms.id, classOfferings.termId)).where(inArray(classOfferings.id, offeringIds)),
    tx.select().from(offeringSlots).where(inArray(offeringSlots.offeringId, offeringIds)),
    tx.select().from(offeringLecturers).where(inArray(offeringLecturers.offeringId, offeringIds)),
    tx.select({ m: classMeetings, room: rooms.name }).from(classMeetings).leftJoin(rooms, eq(rooms.id, classMeetings.roomId))
      .where(inArray(classMeetings.offeringId, offeringIds)).orderBy(asc(classMeetings.date), asc(classMeetings.startsAt), asc(classMeetings.id)),
    tx.select({ offeringId: enrollments.offeringId, studentProfileId: enrollments.studentProfileId, source: enrollments.source, createdAt: enrollments.createdAt, leftAt: enrollments.leftAt, continuedSpans: continuedSpansSql })
      .from(enrollments).where(inArray(enrollments.offeringId, offeringIds)),
  ])
  // The absensi marks and each meeting's dosen, read by class as the meetings are rather than binding a parameter per
  // meeting (a term has thousands). After the five above, so a call never holds more connections than it did.
  const ofClasses = and(inArray(classMeetings.offeringId, offeringIds),
    range && or(between(classMeetings.date, range.from, range.to), between(classMeetings.originalDate, range.from, range.to)))
  const inRange = (m: { date: string; originalDate: string }) => !range || (m.date >= range.from && m.date <= range.to) || (m.originalDate >= range.from && m.originalDate <= range.to)
  const [marks, taught] = rows.length ? await Promise.all([
    tx.select({ meetingId: meetingAttendance.meetingId, studentProfileId: meetingAttendance.studentProfileId }).from(meetingAttendance)
      .innerJoin(classMeetings, eq(classMeetings.id, meetingAttendance.meetingId)).where(ofClasses),
    tx.select({ meetingId: meetingLecturers.meetingId, id: users.id, name: users.name }).from(meetingLecturers).innerJoin(users, eq(users.id, meetingLecturers.userId))
      .innerJoin(classMeetings, eq(classMeetings.id, meetingLecturers.meetingId)).where(ofClasses).orderBy(asc(users.name), asc(users.id)),
  ]) : [[], []]
  const deleted = grouped(await deletedOf(tx, offeringIds), (d) => d.offeringId)
  const marked = new Map<string, Set<string>>()
  for (const k of marks) marked.set(k.meetingId, (marked.get(k.meetingId) ?? new Set()).add(k.studentProfileId))
  const today = witaDate(new Date())
  const rowsOf = grouped(rows, (r) => r.m.offeringId)
  const slotsOf = grouped(slots, (s) => s.offeringId)
  const dosenOf = grouped(dosen, (d) => d.offeringId)
  const enrolledOf = grouped(enrolled, (r) => r.offeringId)
  const taughtOf = grouped(taught, (t) => t.meetingId)
  for (const o of offerings) {
    const mine = rowsOf.get(o.id) ?? []
    const expected = o.startsOn && o.endsOn ? expectedMeetings(slotsOf.get(o.id) ?? [], o.startsOn, o.endsOn) : []
    // Paired in id order within a time, as syncMeetings and resetMeeting pair, so paired says what Kembalikan ke jadwal finds
    const byId = mine.map((r) => r.m).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const row = new Map(pairMeetings(expected, byId, deleted.get(o.id) ?? []).filter((p) => p.m && p.e).map((p) => [p.m!.id, p.e!]))
    const usual = (dosenOf.get(o.id) ?? []).map((d) => d.userId)
    const classEnrolled = enrolledOf.get(o.id) ?? []
    let n = 0
    out.set(o.id, mine.flatMap(({ m, room }) => {
      const number = m.cancelledReason === null ? ++n : null
      if (!inRange(m)) return []
      const e = row.get(m.id)
      const lecturers = (taughtOf.get(m.id) ?? []).map((t) => ({ id: t.id, name: t.name }))
      // An unedited meeting is the jadwal as it stood: a later change of the weekly row or the dosen isn't a change of it
      const differs = {
        tanggal: m.date !== m.originalDate,
        jam: m.edited && !!e && (hhmm(m.startsAt) !== e.startsAt || hhmm(m.endsAt) !== e.endsAt),
        ruang: m.edited && !!e && m.roomId !== e.roomId,
        dosen: m.edited && !sameSet(lecturers.map((l) => l.id), usual),
      }
      return [{
        id: m.id, offeringId: m.offeringId, number,
        originalDate: m.originalDate, originalStartsAt: hhmm(m.originalStartsAt), date: m.date, startsAt: hhmm(m.startsAt), endsAt: hhmm(m.endsAt),
        room: m.roomId && room ? { id: m.roomId, name: room } : null, lecturers,
        edited: m.edited, cancelledReason: m.cancelledReason, needsCheck: m.needsCheck, paired: !!e, makeUpReason: m.makeUpReason,
        changes: MEETING_CHANGES.filter((c) => differs[c]),
        attendance: m.date > today || m.cancelledReason !== null ? null : (() => {
          const done = marked.get(m.id) ?? new Set<string>()
          const listed = new Set([...done, ...classEnrolled.filter((r) => listedOn(r, m.date, o.startsOn)).map((r) => r.studentProfileId)])
          return { filled: done.size, listed: listed.size }
        })(),
      }]
    }))
  }
  return out
}

/** A mata kuliah's meetings, those to check first. The caller has checked it exists. */
export async function listMeetings(tx: DbOrTx, offeringId: string): Promise<Meeting[]> {
  const all = (await meetingViews(tx, [offeringId])).get(offeringId) ?? []
  return [...all.filter((m) => m.needsCheck), ...all.filter((m) => !m.needsCheck)]
}

/**
 * The Kalender's weeks: every meeting of the term's live mata kuliah whose date, or original date, is between from and
 * to (inclusive), so a moved meeting shows at both. Every meeting of the term is still read, as a meeting's number counts
 * those before it; only the asked weeks are built, with their absensi and dosen (meetingViews `range`).
 */
// The mata kuliah facts a meeting is shown with (its course and kelas)
const offeringInfo = (tx: DbOrTx, where: ReturnType<typeof and>) =>
  tx.select({ id: classOfferings.id, courseId: courses.id, code: courses.code, name: courses.name, cohortId: cohorts.id, jurusanCode: jurusan.code, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label })
    .from(classOfferings).innerJoin(courses, eq(courses.id, classOfferings.courseId)).innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId)).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(where)
const withOffering = (m: Meeting, o: Awaited<ReturnType<typeof offeringInfo>>[number]): WeekMeeting =>
  ({ ...m, offering: { id: o.id, course: { id: o.courseId, code: o.code, name: o.name }, cohort: { id: o.cohortId, name: o.label } } })

export async function meetingsBetween(tx: DbOrTx, termId: string, from: string, to: string): Promise<WeekMeeting[]> {
  const live = await offeringInfo(tx, and(eq(classOfferings.termId, termId), isNull(classOfferings.cancelledAt)))
  const views = await meetingViews(tx, live.map((o) => o.id), { from, to })
  return live.flatMap((o) => (views.get(o.id) ?? []).map((m) => withOffering(m, o)))
    .sort((a, b) => a.date.localeCompare(b.date) || a.startsAt.localeCompare(b.startsAt))
}

/** One meeting with its mata kuliah, cancelled or not; undefined when there is none. */
export async function meetingWithOffering(tx: DbOrTx, meetingId: string): Promise<WeekMeeting | undefined> {
  const [found] = await tx.select({ offeringId: classMeetings.offeringId }).from(classMeetings).where(eq(classMeetings.id, meetingId))
  if (!found) return undefined
  const [o] = await offeringInfo(tx, eq(classOfferings.id, found.offeringId))
  const m = ((await meetingViews(tx, [found.offeringId])).get(found.offeringId) ?? []).find((x) => x.id === meetingId)
  return o && m ? withOffering(m, o) : undefined
}

// Changing one meeting (Ubah pertemuan, Batalkan, Batal dibatalkan, Kembalikan ke jadwal, Hapus). Each locks the mata
// kuliah row first, as every class write does, so a rebuild running for it waits or goes first.

async function lockMeeting(tx: DbOrTx, id: string) {
  // Before the class row: Tutup and Mulai hold it exclusive, so this write lands before Tutup or sees the semester closed
  await classRowsShared(tx)
  const [found] = await tx.select({ offeringId: classMeetings.offeringId }).from(classMeetings).where(eq(classMeetings.id, id))
  if (!found) throw meetingNotFound()
  const o = await lockOpenClass(tx, found.offeringId)
  const [m] = await tx.select().from(classMeetings).where(eq(classMeetings.id, id)).for('update')
  if (!m) throw meetingNotFound()
  const before = { date: m.date, startsAt: hhmm(m.startsAt), endsAt: hhmm(m.endsAt), roomId: m.roomId, cancelledReason: m.cancelledReason, lecturerIds: (await tx.select().from(meetingLecturers).where(eq(meetingLecturers.meetingId, id))).map((l) => l.userId).sort() }
  return { m, termId: o.termId, before }
}

// Tambah, Ubah, Batal dibatalkan and Kembalikan ke jadwal all put a meeting on at a time: never on top of another live one of its class
async function assertNoOverlap(tx: DbOrTx, offeringId: string, id: string | null, at: { date: string; startsAt: string; endsAt: string }) {
  const overlap = await tx.select({ id: classMeetings.id }).from(classMeetings).where(and(
    eq(classMeetings.offeringId, offeringId), eq(classMeetings.date, at.date), id ? ne(classMeetings.id, id) : undefined, isNull(classMeetings.cancelledReason),
    lt(classMeetings.startsAt, at.endsAt), gt(classMeetings.endsAt, at.startsAt),
  ))
  if (overlap.length) throw new AppError(400, 'MEETING_OVERLAP', 'Bertumpuk dengan pertemuan lain kelas kuliah ini pada tanggal itu')
}

const viewOf = async (tx: DbOrTx, m: { id: string; offeringId: string }) => ((await meetingViews(tx, [m.offeringId])).get(m.offeringId) ?? []).find((x) => x.id === m.id)!

async function setLecturersOf(tx: DbOrTx, meetingId: string, userIds: string[]) {
  await tx.delete(meetingLecturers).where(eq(meetingLecturers.meetingId, meetingId))
  if (userIds.length) await tx.insert(meetingLecturers).values([...new Set(userIds)].map((userId) => ({ meetingId, userId })))
}

type MeetingState = { date: string; startsAt: string; endsAt: string; roomId: string | null; lecturerIds: string[]; cancelledReason: string | null }
type MeetingInput = { date: string; startsAt: string; endsAt: string; roomId: string | null; lecturerIds: string[]; before?: MeetingState }

// The date is in the semester, and the room exists and is active; one switched off is kept where the meeting had it (`hadRoom`)
async function assertDateAndRoom(tx: DbOrTx, termId: string, input: MeetingInput, hadRoom: string | null) {
  const t = firstRow(await tx.select({ startsOn: terms.startsOn, endsOn: terms.endsOn }).from(terms).where(eq(terms.id, termId)))
  if (!t.startsOn || !t.endsOn || input.date < t.startsOn || input.date > t.endsOn) throw new AppError(400, 'MEETING_DATE', 'Tanggal harus di dalam tanggal semester')
  if (input.roomId) {
    const [room] = await tx.select({ name: rooms.name, isActive: rooms.isActive }).from(rooms).where(eq(rooms.id, input.roomId)).for('share')
    if (!room) throw new AppError(400, 'ROOM_NOT_FOUND', 'Ruang tidak ditemukan. Muat ulang daftar ruang, lalu pilih lagi.')
    if (!room.isActive && input.roomId !== hadRoom) throw roomInactive(room.name)
  }
}

/**
 * Tambah pertemuan: one meeting outside the weekly jadwal, kept as an extra (keptExtra), so a rebuild neither moves, removes
 * nor flags it. At the date and time of a deleted one it takes that week's place in the jadwal again.
 */
export async function addMeeting(offeringId: string, input: MeetingInput, actor: Actor): Promise<Meeting> {
  return db.transaction(async (tx) => {
    await classRowsShared(tx)
    const o = await lockOpenClass(tx, offeringId)
    await assertDateAndRoom(tx, o.termId, input, null)
    await assertActiveLecturers(tx, input.lecturerIds)
    await assertNoOverlap(tx, offeringId, null, input)
    const at = { date: input.date, startsAt: input.startsAt, endsAt: input.endsAt, roomId: input.roomId }
    const m = firstRow(await tx.insert(classMeetings).values({ offeringId, originalDate: input.date, originalStartsAt: input.startsAt, ...at, edited: true, keptExtra: true }).returning({ id: classMeetings.id, offeringId: classMeetings.offeringId }))
    await tx.delete(deletedMeetings).where(and(eq(deletedMeetings.offeringId, offeringId), eq(deletedMeetings.originalDate, input.date), eq(deletedMeetings.originalStartsAt, input.startsAt)))
    await setLecturersOf(tx, m.id, input.lecturerIds)
    await recordAudit({ actorId: actor.id, action: 'class_meeting.added', entityType: 'class_meeting', entityId: m.id, after: { offeringId, ...at, lecturerIds: [...new Set(input.lecturerIds)].sort() }, ip: actor.ip }, tx)
    return viewOf(tx, m)
  })
}

export async function changeMeeting(id: string, input: MeetingInput, actor: Actor): Promise<Meeting> {
  return db.transaction(async (tx) => {
    const { m, termId, before } = await lockMeeting(tx, id)
    // A save that changes nothing doesn't make it edited, which would keep it from later dosen and jadwal changes. A
    // flagged one is the exception: saving it as it is keeps it as an extra (keptExtra)
    const sameAsBefore = before.date === input.date && before.startsAt === input.startsAt && before.endsAt === input.endsAt && before.roomId === input.roomId
      && sameSet(before.lecturerIds, [...new Set(input.lecturerIds)])
    if (sameAsBefore && !m.needsCheck) return viewOf(tx, m)
    // The form opened an older meeting: someone saved it, or a jadwal or dosen change rebuilt it, in between (SAK-48)
    const was = input.before
    if (was && !(was.date === before.date && was.startsAt === before.startsAt && was.endsAt === before.endsAt && was.roomId === before.roomId
      && was.cancelledReason === before.cancelledReason && sameSet(before.lecturerIds, [...new Set(was.lecturerIds)]))) {
      throw new AppError(409, 'PERTEMUAN_BERUBAH', 'Pertemuan ini baru diubah orang lain. Periksa yang tampil sekarang, lalu ubah lagi bila perlu. Tidak ada yang disimpan.')
    }
    await assertDateAndRoom(tx, termId, input, m.roomId)
    // Only dosen newly put on it: a past meeting keeps the one who taught it, even if switched off since
    await assertActiveLecturers(tx, input.lecturerIds.filter((u) => !before.lecturerIds.includes(u)))
    if (input.date > witaDate(new Date()) && (await hasAttendance(tx, id))) throw hasAttendanceError()
    await assertNoOverlap(tx, m.offeringId, id, input)
    // A cancelled meeting moved to another date is its make-up: on again, remembering why the first date was cancelled
    const makeUp = m.cancelledReason !== null && input.date !== m.date
    await tx.update(classMeetings).set({
      date: input.date, startsAt: input.startsAt, endsAt: input.endsAt, roomId: input.roomId, edited: true, needsCheck: false,
      keptExtra: m.keptExtra || m.needsCheck,
      ...(makeUp ? { cancelledReason: null, makeUpReason: m.cancelledReason } : {}),
      updatedAt: new Date(),
    }).where(eq(classMeetings.id, id))
    await setLecturersOf(tx, id, input.lecturerIds)
    await recordAudit({ actorId: actor.id, action: 'class_meeting.changed', entityType: 'class_meeting', entityId: id, before, after: { date: input.date, startsAt: input.startsAt, endsAt: input.endsAt, roomId: input.roomId, lecturerIds: [...new Set(input.lecturerIds)].sort() }, ip: actor.ip }, tx)
    return viewOf(tx, m)
  })
}

export async function cancelMeeting(id: string, reason: string, actor: Actor): Promise<Meeting> {
  return db.transaction(async (tx) => {
    const { m, before } = await lockMeeting(tx, id)
    // A meeting that was held, with its absensi, isn't cancelled after the fact
    if (await hasAttendance(tx, id)) throw hasAttendanceError()
    await tx.update(classMeetings).set({ cancelledReason: reason, edited: true, updatedAt: new Date() }).where(eq(classMeetings.id, id))
    await recordAudit({ actorId: actor.id, action: 'class_meeting.cancelled', entityType: 'class_meeting', entityId: id, before, after: { cancelledReason: reason }, ip: actor.ip }, tx)
    return viewOf(tx, m)
  })
}

// Batal dibatalkan: the meeting is on again where it stood; it stays edited, so a rebuild still leaves it
export async function restoreMeeting(id: string, actor: Actor): Promise<Meeting> {
  return db.transaction(async (tx) => {
    const { m, before } = await lockMeeting(tx, id)
    await assertNoOverlap(tx, m.offeringId, id, m)
    await tx.update(classMeetings).set({ cancelledReason: null, updatedAt: new Date() }).where(eq(classMeetings.id, id))
    await recordAudit({ actorId: actor.id, action: 'class_meeting.restored', entityType: 'class_meeting', entityId: id, before, after: { cancelledReason: null }, ip: actor.ip }, tx)
    return viewOf(tx, m)
  })
}

// What the weekly jadwal expects of the week this meeting belongs to; undefined when no row pairs with it
async function rowOf(tx: DbOrTx, m: MeetingRow, termId: string): Promise<ExpectedMeeting | undefined> {
  const t = firstRow(await tx.select({ startsOn: terms.startsOn, endsOn: terms.endsOn }).from(terms).where(eq(terms.id, termId)))
  const slots = await tx.select().from(offeringSlots).where(eq(offeringSlots.offeringId, m.offeringId))
  const expected = t.startsOn && t.endsOn ? expectedMeetings(slots, t.startsOn, t.endsOn) : []
  // The order syncMeetings pairs in, so both agree on which meeting a week belongs to when two share an original date
  const all = await tx.select().from(classMeetings).where(eq(classMeetings.offeringId, m.offeringId)).orderBy(asc(classMeetings.originalDate), asc(classMeetings.originalStartsAt), asc(classMeetings.id))
  return pairMeetings(expected, all, await deletedOf(tx, [m.offeringId])).find((p) => p.m?.id === m.id)?.e
}

// Kembalikan ke jadwal: the weekly jadwal row its weekday pairs with, and the mata kuliah's dosen, again
export async function resetMeeting(id: string, actor: Actor): Promise<Meeting> {
  return db.transaction(async (tx) => {
    const { m, termId, before } = await lockMeeting(tx, id)
    const e = await rowOf(tx, m, termId)
    if (!e) throw new AppError(409, 'MEETING_NO_ROW', 'Hari ini sudah tidak ada di jadwal mingguan. Ubah atau batalkan pertemuan ini.')
    if (e.originalDate > witaDate(new Date()) && (await hasAttendance(tx, id))) throw hasAttendanceError()
    await assertNoOverlap(tx, m.offeringId, id, { date: e.originalDate, startsAt: e.startsAt, endsAt: e.endsAt })
    await tx.update(classMeetings).set({ originalStartsAt: e.originalStartsAt, date: e.originalDate, startsAt: e.startsAt, endsAt: e.endsAt, roomId: e.roomId, edited: false, cancelledReason: null, needsCheck: false, keptExtra: false, makeUpReason: null, updatedAt: new Date() }).where(eq(classMeetings.id, id))
    await setLecturersOf(tx, id, (await tx.select().from(offeringLecturers).where(eq(offeringLecturers.offeringId, m.offeringId))).map((l) => l.userId))
    await recordAudit({ actorId: actor.id, action: 'class_meeting.reset', entityType: 'class_meeting', entityId: id, before, after: { date: e.originalDate, startsAt: e.startsAt, endsAt: e.endsAt, roomId: e.roomId }, ip: actor.ip }, tx)
    return viewOf(tx, m)
  })
}

// Hapus pertemuan: gone for good, unlike Batalkan. One the weekly jadwal still has a row for leaves its week marked deleted,
// so a rebuild doesn't make it again. One with absensi, materi, metode or catatan, the record that it was held, stays
export async function deleteMeeting(id: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const { m, termId, before } = await lockMeeting(tx, id)
    if (await hasAttendance(tx, id)) throw hasAttendanceError()
    if (m.materi || m.metode || m.catatan) throw new AppError(409, 'MEETING_HAS_MATERI', 'Pertemuan ini sudah ada Materi Pokok, Metode Pembelajaran, atau Catatannya. Kosongkan semuanya dulu di Absensi.')
    if (await rowOf(tx, m, termId)) await tx.insert(deletedMeetings).values({ offeringId: m.offeringId, originalDate: m.originalDate, originalStartsAt: m.originalStartsAt }).onConflictDoNothing()
    await tx.delete(classMeetings).where(eq(classMeetings.id, id))
    await recordAudit({ actorId: actor.id, action: 'class_meeting.deleted', entityType: 'class_meeting', entityId: id, before: { ...before, offeringId: m.offeringId, originalDate: m.originalDate }, ip: actor.ip }, tx)
  })
}

/** Whether a meeting has started by `time` on `today` (WITA): on an earlier day, or today from its start time */
const hasStarted = (m: { date: string; startsAt: string }, today: string, time: string): boolean =>
  m.date < today || (m.date === today && hhmm(m.startsAt) <= time)

/**
 * The opposite of hasStarted, in SQL: a meeting is still to come until it starts. The switch-off check (users/service.ts)
 * and Pulihkan share it (audit 2026-12-09, SAK-81).
 */
export const stillToCome = (now: Date) => {
  const today = witaDate(now)
  return or(gt(classMeetings.date, today), and(eq(classMeetings.date, today), gt(classMeetings.startsAt, witaTime(now))))
}

/** A meeting dated after the day of Tutup semester (WITA): nobody can fill its absensi any more, so no count takes it (SAK-79) */
export const afterTutup = (m: { date: string }, closedAt: Date | null): boolean => closedAt !== null && m.date > witaDate(closedAt)

/**
 * Whether a meeting counts in the absensi recaps: once it has started (WITA) or has absensi, as Beranda dosen waits for its
 * start; never one after Tutup (afterTutup). Cancelled ones are the caller's.
 */
export function meetingHappened(m: { date: string; startsAt: string }, hasAbsensi: boolean, closedAt: Date | null, now = new Date()): boolean {
  return !afterTutup(m, closedAt) && (hasAbsensi || hasStarted(m, witaDate(now), witaTime(now)))
}

/** Dosen taken off this mata kuliah's meetings to come because they were switched off or lost the role (Pulihkan). */
export async function dropInactiveMeetingLecturers(tx: DbOrTx, offeringId: string, now = new Date()): Promise<string[]> {
  const rows = await tx.select({ meetingId: meetingLecturers.meetingId, id: users.id, name: users.name, isActive: users.isActive })
    .from(meetingLecturers).innerJoin(classMeetings, eq(classMeetings.id, meetingLecturers.meetingId)).innerJoin(users, eq(users.id, meetingLecturers.userId))
    .where(and(eq(classMeetings.offeringId, offeringId), stillToCome(now))).orderBy(asc(users.id)).for('share', { of: users })
  if (!rows.length) return []
  const dosen = new Set((await tx.select({ id: userRoles.userId }).from(userRoles).where(and(inArray(userRoles.userId, [...new Set(rows.map((r) => r.id))]), eq(userRoles.role, 'dosen')))).map((r) => r.id))
  const gone = rows.filter((r) => !r.isActive || !dosen.has(r.id))
  for (const g of gone) await tx.delete(meetingLecturers).where(and(eq(meetingLecturers.meetingId, g.meetingId), eq(meetingLecturers.userId, g.id)))
  return [...new Set(gone.map((g) => g.name))]
}

/**
 * The running semester's meetings a dosen is a dosen of, on live mata kuliah (none after Tutup, whose absensi can't be saved, SAK-73): all of them (the Beranda dosen), or only
 * those on a mata kuliah they don't teach (their dosen pengganti meetings).
 */
export async function dosenMeetings(tx: DbOrTx, userId: string, penggantiOnly = false): Promise<WeekMeeting[]> {
  const rows = await tx.selectDistinct({ id: classMeetings.id, offeringId: classMeetings.offeringId }).from(meetingLecturers)
    .innerJoin(classMeetings, eq(classMeetings.id, meetingLecturers.meetingId))
    .innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .where(and(eq(meetingLecturers.userId, userId), eq(terms.isActive, true), isNull(terms.closedAt), isNull(classOfferings.cancelledAt),
      penggantiOnly ? notExists(tx.select().from(offeringLecturers).where(and(eq(offeringLecturers.offeringId, classMeetings.offeringId), eq(offeringLecturers.userId, userId)))) : undefined))
  if (!rows.length) return []
  const offeringIds = [...new Set(rows.map((r) => r.offeringId))]
  const [info, views] = await Promise.all([offeringInfo(tx, inArray(classOfferings.id, offeringIds)), meetingViews(tx, offeringIds)])
  const ids = new Set(rows.map((r) => r.id))
  return info.flatMap((o) => (views.get(o.id) ?? []).filter((m) => ids.has(m.id)).map((m) => withOffering(m, o)))
    .sort((a, b) => a.date.localeCompare(b.date) || a.startsAt.localeCompare(b.startsAt))
}
