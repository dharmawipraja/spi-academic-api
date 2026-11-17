import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { userRoles } from '../auth/schema.ts'
import { assertPartner } from '../partners/service.ts'
import { targets } from '../students/bulk.ts'
import type { BulkTarget } from '../students/bulk.ts'
import { CURRENT_STATUSES, studentProfiles } from '../students/schema.ts'
import type { StudentStatus } from '../students/schema.ts'
import { assertLecturer, beforeMagangStart, isAway, isFinal, mapPgError } from '../students/service.ts'
import { latestMagang, magang, magangPlaces } from './schema.ts'
import type { MagangUndoStep } from './state.ts'

// Why a student a bulk magang action reached was left as they were. One per program entry (`id`), so the screen can
// keep exactly the skipped ones ticked
export const MagangSkip = z.object({
  id: z.string(),
  nim: z.string(),
  name: z.string(),
  reason: z.enum(['BUKAN_IN_HOUSE', 'TIDAK_SEDANG_MAGANG', 'TANGGAL_PINDAH', 'TEMPAT_SAMA', 'TANGGAL_SELESAI', 'LANGKAH_BERUBAH', 'PEMBIMBING_TIDAK_AKTIF', 'PROGRAM_LAIN_AKTIF']),
})
export type MagangSkip = z.infer<typeof MagangSkip>

// changedIds: the program entries changed, so Urungkan reaches them after a "select all matching" action too
export const MagangBulkResult = z.object({ changed: z.number().int(), changedIds: z.array(z.string()), skipped: z.array(MagangSkip) }).openapi('MagangBulkResult')
export type MagangBulkResult = z.infer<typeof MagangBulkResult>

const skip = (rows: { id: string; nim: string; name: string }[], reason: MagangSkip['reason']): MagangSkip[] =>
  rows.map((r) => ({ id: r.id, nim: r.nim, name: r.name, reason }))
const result = (changed: { id: string }[], skipped: MagangSkip[]): MagangBulkResult => ({ changed: changed.length, changedIds: changed.map((r) => r.id), skipped })

/**
 * The one way a magang is made: the magang and its first place. Status and audit stay with the caller.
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
      return result(starting, skip(rows.filter((r) => r.status !== 'in_house'), 'BUKAN_IN_HOUSE'))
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
      return result(finishing, skipped)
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
      const scope = supervisorOf ? and(eq(latestMagang.supervisorId, supervisorOf), eq(studentProfiles.status, 'training')) : undefined
      const locked = await targets(target, tx, true, scope)
      const current = await ongoingOf(tx, locked.filter((r) => r.status === 'training').map((r) => r.id))
      // The scope read the pembimbing as it was before the lock; a Ganti pembimbing that went first shows only here
      const rows = supervisorOf ? locked.filter((r) => current.get(r.id)?.supervisorId === supervisorOf) : locked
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
      return result(moving, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

/** Ganti pembimbing: the ongoing magang of each Training student gets the new dosen, in place. One already under that dosen is left as is, uncounted. */
export async function changeSupervisor(target: BulkTarget, input: { supervisorId: string }, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      await assertLecturer(tx, input.supervisorId)
      const rows = await targets(target, tx, true)
      const current = await ongoingOf(tx, rows.filter((r) => r.status === 'training').map((r) => r.id))
      const changing = rows.filter((r) => current.has(r.id) && current.get(r.id)!.supervisorId !== input.supervisorId)
      for (const r of changing) {
        await tx.update(magang).set({ supervisorId: input.supervisorId, updatedAt: new Date() }).where(eq(magang.id, current.get(r.id)!.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.supervisor_changed', entityType: 'student', entityId: r.id,
          before: { supervisorId: current.get(r.id)!.supervisorId }, after: { supervisorId: input.supervisorId }, ip: actor.ip,
        }, tx)
      }
      return result(changing, skip(rows.filter((r) => !current.has(r.id)), 'TIDAK_SEDANG_MAGANG'))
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
  // Lulus and Naik program close the entry; a later program only grows from one of those (Lanjut program)
  if (!p || isFinal(p.status)) return null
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
 * on the same students ("Urungkan"). Anyone whose last step is another (or none) is skipped and named, and so is anyone
 * a reopened magang would put under a dosen no longer active, or in Training beside another studying program entry.
 */
export async function undoMagangStep(input: { ids: string[]; step: MagangUndoStep }, actor: Actor): Promise<MagangBulkResult> {
  try {
    return await db.transaction(async (tx) => {
      // Locked before the step is read: an upload or another undo of the same student goes first or waits
      const rows = await targets({ ids: input.ids }, tx, true)
      const skipped: MagangSkip[] = [], changed: typeof rows = []
      for (const r of rows) {
        const last = await lastStep(tx, r.id)
        if (last?.step !== input.step) { skipped.push(...skip([r], 'LANGKAH_BERUBAH')); continue }
        const { p, m } = last
        if (last.step === 'selesai' || last.step === 'berhenti') {
          // Training needs an active pembimbing. assertLecturer share-locks the dosen, so switching them off waits for this or goes first.
          try {
            await assertLecturer(tx, m.supervisorId)
          } catch (err) {
            if (!(err instanceof AppError && err.code === 'NOT_A_LECTURER')) throw err
            skipped.push(...skip([r], 'PEMBIMBING_TIDAK_AKTIF'))
            continue
          }
        }
        // Back from Keluar, Training must not stand beside another studying entry (student_profiles_one_studying)
        if (last.step === 'berhenti' && p.status === 'keluar') {
          const [other] = await tx.select({ id: studentProfiles.id }).from(studentProfiles)
            .where(and(eq(studentProfiles.studentId, r.studentId), inArray(studentProfiles.status, [...CURRENT_STATUSES]), ne(studentProfiles.id, r.id)))
          if (other) { skipped.push(...skip([r], 'PROGRAM_LAIN_AKTIF')); continue }
        }
        const [place] = await tx.select({ id: magangPlaces.id, partnerId: magangPlaces.partnerId, since: magangPlaces.since }).from(magangPlaces)
          .where(eq(magangPlaces.magangId, m.id)).orderBy(sql`${magangPlaces.since} desc nulls last`).limit(1)
        if (last.step === 'mulai') await tx.delete(magang).where(eq(magang.id, m.id))
        else if (last.step === 'pindah') await tx.delete(magangPlaces).where(eq(magangPlaces.id, place.id))
        else await tx.update(magang).set({ endedOn: null, endedAs: null, updatedAt: new Date() }).where(eq(magang.id, m.id))
        // A Keluar student's sessions ended with the Keluar; they sign in again, so nothing comes back
        const back = last.step === 'mulai' ? { status: 'in_house' as const, statusSince: m.sinceBefore }
          : last.step === 'pindah' ? undefined : { status: 'training' as const, statusSince: m.startedOn, statusReason: null }
        if (back) await tx.update(studentProfiles).set({ ...back, updatedAt: new Date() }).where(eq(studentProfiles.id, r.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.undone', entityType: 'student', entityId: r.id,
          before: { ...p, ojtPartnerId: place.partnerId, supervisorId: m.supervisorId },
          // The place a Batalkan pindah deletes is kept here, its day included: nothing else remembers it
          after: { step: last.step, ...back, ...(last.step === 'pindah' && { deletedPlace: { partnerId: place.partnerId, since: place.since } }) }, ip: actor.ip,
        }, tx)
        changed.push(r)
      }
      return result(changed, skipped)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

const placeNotFound = () => new AppError(404, 'MAGANG_PLACE_NOT_FOUND', 'Tempat magang tidak ditemukan')
const magangLocked = () => new AppError(409, 'MAGANG_LOCKED', 'Magang mahasiswa yang sudah Lulus atau Naik program tidak diubah lagi.')
const noEndDate = () => new AppError(400, 'NO_END_DATE', 'Tanggal selesai hanya bisa diperbaiki pada tempat terakhir dari magang yang sudah berakhir.')
const placeDateOrder = () => new AppError(400, 'PLACE_DATE_ORDER', 'Tempat ini harus dimulai setelah tempat sebelumnya dan sebelum tempat berikutnya.')
const samePlace = () => new AppError(400, 'TEMPAT_SAMA', 'Tempat OJT ini sama dengan tempat sebelum atau sesudahnya.')
const notADosen = () => new AppError(400, 'NOT_A_LECTURER', 'Pengguna ini bukan dosen.')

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
      const all = await tx.select({ id: magangPlaces.id, partnerId: magangPlaces.partnerId, since: magangPlaces.since }).from(magangPlaces).where(eq(magangPlaces.magangId, m.id)).orderBy(sql`${magangPlaces.since} asc nulls first`)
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
      if (ojtPartnerId) {
        await assertPartner(tx, ojtPartnerId)
        // Pindah tempat never moves a student to where they are, so a fix doesn't make two places in a row the same
        if (ojtPartnerId === all[i - 1]?.partnerId || ojtPartnerId === all[i + 1]?.partnerId) throw samePlace()
      }
      // An ongoing magang needs an active dosen; an ended one records who supervised it, even someone switched off since
      if (supervisorId && !m.endedAs) await assertLecturer(tx, supervisorId)
      if (supervisorId && m.endedAs && !(await tx.select({ id: userRoles.userId }).from(userRoles).where(and(eq(userRoles.userId, supervisorId), eq(userRoles.role, 'dosen')))).length) throw notADosen()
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
