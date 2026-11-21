import { asc, eq, inArray } from 'drizzle-orm'
import type { DbOrTx } from '../../db/client.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { terms } from '../terms/schema.ts'
import { classMeetings, classOfferings, meetingLecturers, offeringLecturers, offeringSlots } from './schema.ts'

// Pertemuan (spec 2026-11-21-pertemuan-design.md): every weekly jadwal row becomes one meeting per week of the semester.
// A meeting's original date and time (where the weekly jadwal put it) are its identity; Staf Akademik's edits never move them.

type WeekRow = { day: number; startsAt: string; endsAt: string; roomId: string | null }
export type ExpectedMeeting = { originalDate: string; originalStartsAt: string; startsAt: string; endsAt: string; roomId: string | null }
export type SyncResult = { created: number; updated: number; removed: number; flagged: number }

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

/**
 * Pair a mata kuliah's meetings with what its weekly jadwal expects: by original date, and within one date by time order.
 * Saving the weekly jadwal replaces its rows, so rows have no lasting identity; a weekday is what ties a meeting to it.
 */
export function pairMeetings<M extends Pick<MeetingRow, 'originalDate' | 'originalStartsAt'>>(expected: ExpectedMeeting[], existing: M[]) {
  const dates = [...new Set([...expected.map((e) => e.originalDate), ...existing.map((m) => m.originalDate)])].sort()
  const pairs: { e?: ExpectedMeeting; m?: M }[] = []
  for (const d of dates) {
    const es = expected.filter((e) => e.originalDate === d)
    const ms = existing.filter((m) => m.originalDate === d).sort((a, b) => a.originalStartsAt.localeCompare(b.originalStartsAt))
    for (let i = 0; i < Math.max(es.length, ms.length); i++) pairs.push({ e: es[i], m: ms[i] })
  }
  return pairs
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x))

/**
 * Make a mata kuliah's meetings match its weekly jadwal, its semester's dates and its dosen. Past meetings (date on or
 * before today, WITA), edited ones and cancelled ones are never changed; an edited one that no longer pairs is flagged
 * needsCheck instead of removed. Past weeks are only created while the mata kuliah has no past meeting yet: a jadwal set
 * late still starts at week 1, but moving a row mid-semester doesn't add past weeks next to those that happened.
 * Callers hold the class_offerings row lock and have checked the term is open.
 */
export async function syncMeetings(tx: DbOrTx, offeringId: string, actor: Actor, today = witaDate(new Date())): Promise<SyncResult> {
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
  const hadPast = existing.some((m) => m.date <= today)
  const own = (m: MeetingRow) => m.edited || m.cancelledReason !== null

  const toCreate: ExpectedMeeting[] = []
  const toRemove: string[] = []
  for (const { e, m } of pairMeetings(expected, existing)) {
    if (m && e) {
      if (m.date <= today || own(m)) {
        if (m.needsCheck) {
          await tx.update(classMeetings).set({ needsCheck: false, updatedAt: new Date() }).where(eq(classMeetings.id, m.id))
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
        if (!m.needsCheck) {
          await tx.update(classMeetings).set({ needsCheck: true, updatedAt: new Date() }).where(eq(classMeetings.id, m.id))
          result.flagged++
        }
      } else if (m.date > today) toRemove.push(m.id)
    } else if (e && (e.originalDate > today || !hadPast)) toCreate.push(e)
  }
  if (toRemove.length) {
    await tx.delete(classMeetings).where(inArray(classMeetings.id, toRemove))
    result.removed = toRemove.length
  }
  if (toCreate.length) {
    const made = await tx.insert(classMeetings).values(toCreate.map((e) => ({ offeringId, ...e, date: e.originalDate }))).returning({ id: classMeetings.id })
    if (dosen.length) await tx.insert(meetingLecturers).values(made.flatMap((m) => dosen.map((userId) => ({ meetingId: m.id, userId }))))
    result.created = made.length
  }
  if (result.created || result.updated || result.removed || result.flagged) {
    await recordAudit({ actorId: actor.id, action: 'class_offering.meetings_synced', entityType: 'class_offering', entityId: offeringId, after: result, ip: actor.ip }, tx)
  }
  return result
}
