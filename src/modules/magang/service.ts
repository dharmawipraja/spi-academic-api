import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { assertPartner } from '../partners/service.ts'
import { targets } from '../students/bulk.ts'
import type { BulkTarget } from '../students/bulk.ts'
import { studentProfiles } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertLecturer, beforeMagangStart, isAway, isFinal, mapPgError } from '../students/service.ts'
import { magang, magangPlaces } from './schema.ts'
import type { MagangUndoStep } from './state.ts'

// Why a student a bulk magang action reached was left as they were
export const MagangSkip = z.object({
  nim: z.string(),
  name: z.string(),
  reason: z.enum(['BUKAN_IN_HOUSE', 'TIDAK_SEDANG_MAGANG', 'TANGGAL_PINDAH', 'TEMPAT_SAMA', 'TANGGAL_SELESAI', 'LANGKAH_BERUBAH']),
})
export type MagangSkip = z.infer<typeof MagangSkip>

export const MagangBulkResult = z.object({ changed: z.number().int(), skipped: z.array(MagangSkip) }).openapi('MagangBulkResult')
export type MagangBulkResult = z.infer<typeof MagangBulkResult>

// Two entries of one student share the NIM: named once
const skip = (rows: { nim: string; name: string }[], reason: MagangSkip['reason']): MagangSkip[] =>
  [...new Map(rows.map((r) => [r.nim, { nim: r.nim, name: r.name, reason }])).values()]

/** Sets each profile's Tempat OJT and pembimbing from its latest magang (the current place), or null without one */
export async function syncMirror(tx: DbOrTx, profileIds: string[]): Promise<void> {
  if (!profileIds.length) return
  const latest = sql`(select ${magang.id} from ${magang} where ${magang.studentProfileId} = ${studentProfiles.id} order by ${magang.createdAt} desc limit 1)`
  // updated_at stays: the mirror follows a magang write, whose caller audits the student
  await tx.update(studentProfiles).set({
    supervisorId: sql`(select ${magang.supervisorId} from ${magang} where ${magang.id} = ${latest})`,
    ojtPartnerId: sql`(select ${magangPlaces.partnerId} from ${magangPlaces} where ${magangPlaces.magangId} = ${latest} order by ${magangPlaces.since} desc nulls last limit 1)`,
  }).where(inArray(studentProfiles.id, profileIds))
}

/**
 * The one way a magang is made: the magang, its first place and the mirror. Status and audit stay with the caller.
 * Returns the magang's id.
 */
export async function insertMagang(tx: DbOrTx, m: {
  profileId: string; supervisorId: string; partnerId: string; startedOn: string | null
  endedOn?: string; endedAs?: 'selesai' | 'berhenti'; sinceBefore?: string | null
}): Promise<string> {
  const [row] = await tx.insert(magang).values({
    studentProfileId: m.profileId, supervisorId: m.supervisorId, startedOn: m.startedOn, endedOn: m.endedOn, endedAs: m.endedAs, sinceBefore: m.sinceBefore,
  }).returning({ id: magang.id })
  await tx.insert(magangPlaces).values({ magangId: row.id, partnerId: m.partnerId })
  await syncMirror(tx, [m.profileId])
  return row.id
}

/**
 * A Training student leaving Training ends the ongoing magang on the new status day: as Berhenti for Cuti or Keluar, as
 * Selesai for the laporan akhir (Lulus). A day before its current place began (Mulai for the first) is refused, with
 * `early` as the message when given. Returns the ended magang's id, or undefined when none was ongoing.
 */
export async function endMagangForStatus(tx: DbOrTx, profileId: string, on: string, endedAs: 'selesai' | 'berhenti' = 'berhenti', early?: string): Promise<string | undefined> {
  // Checked here rather than left to magang_dates_order: a later place's day is in another table, and not every caller maps the error
  const [late] = await tx.select({ start: sql<string | null>`coalesce(max(${magangPlaces.since}), max(${magang.startedOn}))` }).from(magangPlaces).innerJoin(magang, eq(magang.id, magangPlaces.magangId))
    .where(and(eq(magang.studentProfileId, profileId), isNull(magang.endedAs)))
  if (late?.start && on < late.start) throw beforeMagangStart(early)
  const [ended] = await tx.update(magang).set({ endedOn: on, endedAs, updatedAt: new Date() }).where(and(eq(magang.studentProfileId, profileId), isNull(magang.endedAs))).returning({ id: magang.id })
  return ended?.id
}

/**
 * Mulai magang: each In house student gets an ongoing magang at that Tempat OJT under that pembimbing, and becomes
 * Training from `since` (today when left out). Anyone else is skipped and named.
 */
export async function startMagang(target: BulkTarget, input: { ojtPartnerId: string; supervisorId: string; since?: string }, actor: Actor): Promise<MagangBulkResult> {
  const startedOn = input.since ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      await assertPartner(tx, input.ojtPartnerId)
      // Share-locks the dosen: switching them off waits for this and then counts these students, or goes first
      await assertLecturer(tx, input.supervisorId)
      const rows = await targets(target, tx, true)
      const starting = rows.filter((r) => r.status === 'in_house')
      for (const r of starting) {
        await insertMagang(tx, { profileId: r.id, supervisorId: input.supervisorId, partnerId: input.ojtPartnerId, startedOn, sinceBefore: r.statusSince })
        await tx.update(studentProfiles).set({ status: 'training', statusSince: startedOn, updatedAt: new Date() }).where(eq(studentProfiles.id, r.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.started', entityType: 'student', entityId: r.id,
          before: { status: r.status, statusSince: r.statusSince },
          after: { status: 'training', statusSince: startedOn, ojtPartnerId: input.ojtPartnerId, supervisorId: input.supervisorId }, ip: actor.ip,
        }, tx)
      }
      return { changed: starting.length, skipped: skip(rows.filter((r) => r.status !== 'in_house'), 'BUKAN_IN_HOUSE') }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/** The ongoing magang of each profile with its current place (the latest by day; the first place has none) */
async function ongoingOf(tx: DbOrTx, profileIds: string[]) {
  const out = new Map<string, { id: string; startedOn: string | null; supervisorId: string; partnerId: string; since: string | null }>()
  if (!profileIds.length) return out
  const rows = await tx.select({ profileId: magang.studentProfileId, id: magang.id, startedOn: magang.startedOn, supervisorId: magang.supervisorId })
    .from(magang).where(and(inArray(magang.studentProfileId, profileIds), isNull(magang.endedAs)))
  const places = await tx.select({ magangId: magangPlaces.magangId, partnerId: magangPlaces.partnerId, since: magangPlaces.since })
    .from(magangPlaces).where(inArray(magangPlaces.magangId, rows.map((r) => r.id))).orderBy(sql`${magangPlaces.since} desc nulls last`)
  for (const r of rows) {
    const place = places.find((p) => p.magangId === r.id)
    if (place) out.set(r.profileId, { id: r.id, startedOn: r.startedOn, supervisorId: r.supervisorId, partnerId: place.partnerId, since: place.since })
  }
  return out
}

/**
 * Selesai magang: each Training student's ongoing magang ends as Selesai on `on` (today when left out) and the student
 * is In house from that day. Kelas and classes stay as they are. Anyone else, or a day before the current place began (Mulai for the first), is skipped and named.
 */
export async function finishMagang(target: BulkTarget, input: { on?: string }, actor: Actor): Promise<MagangBulkResult> {
  const on = input.on ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      const rows = await targets(target, tx, true)
      const current = await ongoingOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const skipped: MagangSkip[] = skip(rows.filter((r) => !current.has(r.id)), 'TIDAK_SEDANG_MAGANG')
      const early = rows.filter((r) => current.has(r.id) && (current.get(r.id)!.since ?? current.get(r.id)!.startedOn) !== null && on < (current.get(r.id)!.since ?? current.get(r.id)!.startedOn)!)
      skipped.push(...skip(early, 'TANGGAL_SELESAI'))
      const finishing = rows.filter((r) => current.has(r.id) && !early.includes(r))
      for (const r of finishing) {
        await tx.update(magang).set({ endedOn: on, endedAs: 'selesai', updatedAt: new Date() }).where(eq(magang.id, current.get(r.id)!.id))
        await tx.update(studentProfiles).set({ status: 'in_house', statusSince: on, updatedAt: new Date() }).where(eq(studentProfiles.id, r.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.finished', entityType: 'student', entityId: r.id,
          before: { status: r.status, statusSince: r.statusSince }, after: { status: 'in_house', statusSince: on, magang: 'selesai' }, ip: actor.ip,
        }, tx)
      }
      return { changed: finishing.length, skipped }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * Pindah tempat: a new place from `on` (today when left out); the student stays Training under the same pembimbing, so
 * Batalkan pindah undoes exactly one step (a new pembimbing is Ganti pembimbing, ruling R12).
 * With `supervisorOf`, only that dosen's Training students are in scope and the rest are dropped without a word, so a dosen
 * is never told another dosen's student's NIM or name.
 */
export async function moveMagang(
  target: BulkTarget, input: { ojtPartnerId: string; on?: string }, actor: Actor, supervisorOf?: string,
): Promise<MagangBulkResult> {
  const on = input.on ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      await assertPartner(tx, input.ojtPartnerId)
      const scope = supervisorOf ? and(eq(studentProfiles.supervisorId, supervisorOf), eq(studentProfiles.status, 'training')) : undefined
      const rows = await targets(target, tx, true, scope)
      const current = await ongoingOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const skipped: MagangSkip[] = skip(rows.filter((r) => !current.has(r.id)), 'TIDAK_SEDANG_MAGANG')
      const moving = []
      const same = [], early = []
      for (const r of rows.filter((r) => current.has(r.id))) {
        const c = current.get(r.id)!
        const start = c.since ?? c.startedOn
        if (c.partnerId === input.ojtPartnerId) same.push(r)
        else if (start !== null && on <= start) early.push(r)
        else moving.push(r)
      }
      skipped.push(...skip(same, 'TEMPAT_SAMA'), ...skip(early, 'TANGGAL_PINDAH'))
      for (const r of moving) {
        const c = current.get(r.id)!
        await tx.insert(magangPlaces).values({ magangId: c.id, partnerId: input.ojtPartnerId, since: on })
        await recordAudit({
          actorId: actor.id, action: 'magang.moved', entityType: 'student', entityId: r.id,
          before: { ojtPartnerId: c.partnerId }, after: { ojtPartnerId: input.ojtPartnerId, since: on }, ip: actor.ip,
        }, tx)
      }
      await syncMirror(tx, moving.map((r) => r.id))
      return { changed: moving.length, skipped }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/** Ganti pembimbing: the ongoing magang of each Training student gets the new dosen, in place */
export async function changeSupervisor(target: BulkTarget, input: { supervisorId: string }, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      await assertLecturer(tx, input.supervisorId)
      const rows = await targets(target, tx, true)
      const current = await ongoingOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const changing = rows.filter((r) => current.has(r.id))
      for (const r of changing) {
        await tx.update(magang).set({ supervisorId: input.supervisorId, updatedAt: new Date() }).where(eq(magang.id, current.get(r.id)!.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.supervisor_changed', entityType: 'student', entityId: r.id,
          before: { supervisorId: current.get(r.id)!.supervisorId }, after: { supervisorId: input.supervisorId }, ip: actor.ip,
        }, tx)
      }
      await syncMirror(tx, changing.map((r) => r.id))
      return { changed: changing.length, skipped: skip(rows.filter((r) => !current.has(r.id)), 'TIDAK_SEDANG_MAGANG') }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/**
 * A Sejak edited by hand moves the magang day it stands for, so the two never disagree (rulings R8, R14): Training's
 * Sejak is the ongoing magang's Mulai; an In house's is the day the latest magang ended Selesai, and a Cuti or Keluar's
 * the day it stopped (Berhenti), while they match.
 */
export async function followStatusSince(tx: DbOrTx, profileId: string, status: StudentStatus, was: string | null, to: string): Promise<void> {
  const [m] = await tx.select({ id: magang.id, endedAs: magang.endedAs, endedOn: magang.endedOn }).from(magang)
    .where(eq(magang.studentProfileId, profileId)).orderBy(desc(magang.createdAt)).limit(1)
  if (!m) return
  const [moves] = await tx.select({ first: sql<string | null>`min(${magangPlaces.since})`, last: sql<string | null>`max(${magangPlaces.since})` })
    .from(magangPlaces).where(eq(magangPlaces.magangId, m.id))
  if (status === 'training' && !m.endedAs) {
    if (moves.first && to >= moves.first) throw beforeMagangStart('Sejak Training adalah Mulai magang, jadi harus sebelum tanggal pindah tempat pertamanya.')
    await tx.update(magang).set({ startedOn: to, updatedAt: new Date() }).where(eq(magang.id, m.id))
  } else if (m.endedOn === was && (isAway(status) ? m.endedAs === 'berhenti' : status === 'in_house' && m.endedAs === 'selesai')) {
    // Before Mulai fails magang_dates_order (mapPgError); before a later place began only this check sees
    if (moves.last && to < moves.last) throw beforeMagangStart()
    await tx.update(magang).set({ endedOn: to, updatedAt: new Date() }).where(eq(magang.id, m.id))
  }
}

/** The profile's latest magang with the step Batalkan would undo on it; null when there is none (spec §5) */
async function lastStep(tx: DbOrTx, profileId: string) {
  const [p] = await tx.select({ status: studentProfiles.status, statusSince: studentProfiles.statusSince, statusReason: studentProfiles.statusReason })
    .from(studentProfiles).where(eq(studentProfiles.id, profileId))
  // Lulus and Naik program close the entry, and so does a later program growing from it
  if (!p || isFinal(p.status)) return null
  if ((await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.previousProfileId, profileId)).limit(1)).length) return null
  const [m] = await tx.select().from(magang).where(eq(magang.studentProfileId, profileId)).orderBy(desc(magang.createdAt)).limit(1)
  if (!m) return null
  let step: MagangUndoStep | null
  if (!m.endedAs) {
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(magangPlaces).where(eq(magangPlaces.magangId, m.id))
    step = n > 1 ? 'pindah' : 'mulai'
  // An ended magang's end is the last step only while the student is still in the status it began, from that day
  } else if (p.statusSince !== m.endedOn) step = null
  else if (m.endedAs === 'selesai') step = p.status === 'in_house' ? 'selesai' : null
  else step = isAway(p.status) ? 'berhenti' : null
  return step ? { step, p, m } : null
}

/** The last magang step Batalkan can undo for this program entry, or null; the student page offers it */
export async function undoStepOf(tx: DbOrTx, profileId: string): Promise<MagangUndoStep | null> {
  return (await lastStep(tx, profileId))?.step ?? null
}

/**
 * Batalkan the last magang step, for each student whose last step is still `step`, so a bulk Mulai or Selesai is undone
 * on the same students ("Urungkan"). Anyone whose last step is another (or none) is skipped and named.
 */
export async function undoMagangStep(input: { ids: string[]; step: MagangUndoStep }, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      // Locked before the step is read: an upload or another undo of the same student goes first or waits
      const rows = await targets({ ids: input.ids }, tx, true)
      const stale = [], changed: string[] = []
      for (const r of rows) {
        const last = await lastStep(tx, r.id)
        if (last?.step !== input.step) { stale.push(r); continue }
        const { p, m } = last
        if (last.step === 'mulai') await tx.delete(magang).where(eq(magang.id, m.id))
        else if (last.step === 'pindah') {
          const [newest] = await tx.select({ id: magangPlaces.id }).from(magangPlaces).where(eq(magangPlaces.magangId, m.id)).orderBy(sql`${magangPlaces.since} desc nulls last`).limit(1)
          await tx.delete(magangPlaces).where(eq(magangPlaces.id, newest.id))
        } else {
          // Selesai or Berhenti: the magang reopens, and Training needs an active pembimbing
          await assertLecturer(tx, m.supervisorId, `Pembimbing magang ${r.name} sudah bukan dosen aktif, jadi magangnya tidak bisa dibuka lagi.`)
          await tx.update(magang).set({ endedOn: null, endedAs: null, updatedAt: new Date() }).where(eq(magang.id, m.id))
        }
        // A Keluar student's sessions ended with the Keluar; they sign in again, so nothing comes back
        const back = last.step === 'mulai' ? { status: 'in_house' as const, statusSince: m.sinceBefore }
          : last.step === 'pindah' ? undefined : { status: 'training' as const, statusSince: m.startedOn, statusReason: null }
        if (back) await tx.update(studentProfiles).set({ ...back, updatedAt: new Date() }).where(eq(studentProfiles.id, r.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.undone', entityType: 'student', entityId: r.id,
          before: { ...p, ojtPartnerId: r.ojtPartnerId, supervisorId: r.supervisorId }, after: { step: last.step, ...back }, ip: actor.ip,
        }, tx)
        changed.push(r.id)
      }
      await syncMirror(tx, changed)
      return { changed: changed.length, skipped: skip(stale, 'LANGKAH_BERUBAH') }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

const placeNotFound = () => new AppError(404, 'MAGANG_PLACE_NOT_FOUND', 'Tempat magang tidak ditemukan')
const magangLocked = () => new AppError(409, 'MAGANG_LOCKED', 'Magang mahasiswa yang sudah Lulus atau Naik program tidak diubah lagi.')
const noEndDate = () => new AppError(400, 'NO_END_DATE', 'Tanggal selesai hanya bisa diperbaiki pada tempat terakhir dari magang yang sudah berakhir.')
const placeDateOrder = () => new AppError(400, 'PLACE_DATE_ORDER', 'Tempat ini harus dimulai setelah tempat sebelumnya dan sebelum tempat berikutnya.')

type PlaceFix = { ojtPartnerId?: string; from?: string; endedOn?: string; supervisorId?: string }

/**
 * Perbaiki data magang: a typo in one place's Tempat OJT or start (Mulai for the first place), its magang's pembimbing,
 * or the end of an ended magang (on its last place), fixed in place with no history line. A status day that stood for
 * the fixed date follows it: Training's Sejak its Mulai, and the In house, Cuti or Keluar the magang's end began.
 */
export async function fixMagangPlace(placeId: string, patch: PlaceFix, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [owner] = await tx.select({ profileId: magang.studentProfileId }).from(magangPlaces).innerJoin(magang, eq(magang.id, magangPlaces.magangId)).where(eq(magangPlaces.id, placeId))
      if (!owner) throw placeNotFound()
      // The student first, as every magang write locks it; the place is read again after, since an undo may have removed it
      const [p] = await tx.select({ status: studentProfiles.status, statusSince: studentProfiles.statusSince }).from(studentProfiles)
        .where(eq(studentProfiles.id, owner.profileId)).for('no key update')
      if (isFinal(p.status)) throw magangLocked()
      const [place] = await tx.select().from(magangPlaces).where(eq(magangPlaces.id, placeId))
      if (!place) throw placeNotFound()
      const [m] = await tx.select().from(magang).where(eq(magang.id, place.magangId))
      const all = await tx.select({ id: magangPlaces.id, since: magangPlaces.since }).from(magangPlaces).where(eq(magangPlaces.magangId, m.id)).orderBy(sql`${magangPlaces.since} asc nulls first`)
      const i = all.findIndex((x) => x.id === placeId)
      const startOf = (x: { since: string | null }) => x.since ?? m.startedOn
      const first = place.since === null
      const last = i === all.length - 1

      // Only what differs counts, so a form sent back as it was writes nothing
      const was: Record<keyof PlaceFix, string | null> = { ojtPartnerId: place.partnerId, from: startOf(place), endedOn: m.endedOn, supervisorId: m.supervisorId }
      const keys = (Object.keys(was) as (keyof PlaceFix)[]).filter((k) => patch[k] !== undefined && patch[k] !== was[k])
      if (!keys.length) return
      const { ojtPartnerId, from, endedOn, supervisorId } = Object.fromEntries(keys.map((k) => [k, patch[k]])) as PlaceFix

      if (endedOn !== undefined && (!m.endedAs || !last)) throw noEndDate()
      if (ojtPartnerId) await assertPartner(tx, ojtPartnerId)
      if (supervisorId) await assertLecturer(tx, supervisorId)
      if (from !== undefined) {
        const before = all[i - 1] && startOf(all[i - 1])
        const after = all[i + 1]?.since
        if ((before && from <= before) || (after && from >= after)) throw placeDateOrder()
      }
      // The last place starts on or before the magang's end; before Mulai would also fail magang_dates_order
      const end = endedOn ?? m.endedOn
      const start = from ?? startOf(place)
      if (last && end && start && end < start) {
        throw from !== undefined ? beforeMagangStart('Tempat ini tidak bisa dimulai setelah magangnya berakhir. Pilih tanggal pada atau sebelum tanggal selesainya.') : beforeMagangStart()
      }

      if (ojtPartnerId || (from && !first)) {
        await tx.update(magangPlaces).set({ ...(ojtPartnerId && { partnerId: ojtPartnerId }), ...(from && !first && { since: from }) }).where(eq(magangPlaces.id, placeId))
      }
      if (supervisorId || (from && first) || endedOn) {
        await tx.update(magang).set({ ...(supervisorId && { supervisorId }), ...(from && first && { startedOn: from }), ...(endedOn && { endedOn }), updatedAt: new Date() }).where(eq(magang.id, m.id))
      }
      if (ojtPartnerId || supervisorId) await syncMirror(tx, [owner.profileId])

      // Training's Sejak is the ongoing magang's Mulai; In house, Cuti or Keluar began on the latest magang's end while it still says so
      let statusSince: string | undefined
      if (from && first && !m.endedAs && p.status === 'training') statusSince = from
      if (endedOn && p.statusSince === m.endedOn && (m.endedAs === 'selesai' ? p.status === 'in_house' : isAway(p.status))) {
        const [latest] = await tx.select({ id: magang.id }).from(magang).where(eq(magang.studentProfileId, owner.profileId)).orderBy(desc(magang.createdAt)).limit(1)
        if (latest.id === m.id) statusSince = endedOn
      }
      if (statusSince) await tx.update(studentProfiles).set({ statusSince, updatedAt: new Date() }).where(eq(studentProfiles.id, owner.profileId))

      await recordAudit({
        actorId: actor.id, action: 'magang.fixed', entityType: 'student', entityId: owner.profileId,
        before: { placeId, ...Object.fromEntries(keys.map((k) => [k, was[k]])), ...(statusSince && { statusSince: p.statusSince }) },
        after: { placeId, ...Object.fromEntries(keys.map((k) => [k, patch[k]])), ...(statusSince && { statusSince }) }, ip: actor.ip,
      }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
