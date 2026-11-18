import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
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
import { addPeriod, currentPeriod, fixPeriodStart, removeLatestPeriod } from '../students/periods.ts'
import { currentPeriods, statusPeriods, studentProfiles } from '../students/schema.ts'
import { assertLecturer, beforeMagangStart, isAway, isFinal, mapPgError } from '../students/service.ts'
import { latestMagang, magang, magangPlaces } from './schema.ts'
import type { MagangUndoStep } from './state.ts'

// Why a student a bulk magang action reached was left as they were. One per program entry (`id`), so the screen can
// keep exactly the skipped ones ticked
export const MagangSkip = z.object({
  id: z.string(),
  nim: z.string(),
  name: z.string(),
  reason: z.enum(['BUKAN_IN_HOUSE', 'TIDAK_SEDANG_MAGANG', 'TANGGAL_PINDAH', 'TEMPAT_SAMA', 'TANGGAL_SELESAI', 'LANGKAH_BERUBAH', 'PEMBIMBING_TIDAK_AKTIF']),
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
  endedOn?: string; endedAs?: 'selesai' | 'berhenti'
}): Promise<string> {
  const [row] = await tx.insert(magang).values({
    studentProfileId: m.profileId, supervisorId: m.supervisorId, startedOn: m.startedOn, endedOn: m.endedOn, endedAs: m.endedAs,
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
 * Training from `since` (today when left out), a new period. Anyone else is skipped and named.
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
        const magangId = await insertMagang(tx, { profileId: r.id, supervisorId: input.supervisorId, partnerId: input.ojtPartnerId, startedOn })
        await addPeriod(tx, r.id, { status: 'training', startedOn, magangId })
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
 * is In house from that day, a new period. Kelas and classes stay as they are. Anyone else, or a day before the current place began (Mulai for the first), is skipped and named.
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
        await addPeriod(tx, r.id, { status: 'in_house', startedOn: on, magangId: current.get(r.id)!.id })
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
      const scope = supervisorOf ? and(eq(latestMagang.supervisorId, supervisorOf), eq(currentPeriods.status, 'training')) : undefined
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

/** The profile's latest magang with the step Batalkan would undo on it; null when there is none (spec §5) */
async function lastStep(tx: DbOrTx, profileId: string) {
  const [p] = await tx.select({ seq: statusPeriods.seq, status: statusPeriods.status, startedOn: statusPeriods.startedOn, reason: statusPeriods.reason, magangId: statusPeriods.magangId })
    .from(statusPeriods).where(and(eq(statusPeriods.studentProfileId, profileId), eq(statusPeriods.current, true)))
  // Lulus and Naik program close the entry; a later program only grows from one of those (Lanjut program)
  if (!p || isFinal(p.status)) return null
  const [m] = await tx.select().from(magang).where(eq(magang.studentProfileId, profileId)).orderBy(desc(magang.createdAt)).limit(1)
  if (!m) return null
  let step: MagangUndoStep | null
  if (!m.endedAs) {
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(magangPlaces).where(eq(magangPlaces.magangId, m.id))
    // Mulai began the current period; an entry made as Training (the form or the import) has none before it to go back to
    step = n > 1 ? 'pindah' : p.magangId === m.id && p.seq > 1 ? 'mulai' : null
  // An ended magang's end is the last step only while the current period is the one that end began, and not an entry's
  // first period (an imported row back from magang), which has no Training period to go back to
  } else if (p.magangId !== m.id || p.seq === 1) step = null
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
 * a reopened magang would put under a dosen no longer active.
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
        const [place] = await tx.select({ id: magangPlaces.id, partnerId: magangPlaces.partnerId, since: magangPlaces.since }).from(magangPlaces)
          .where(eq(magangPlaces.magangId, m.id)).orderBy(sql`${magangPlaces.since} desc nulls last`).limit(1)
        // Every step but Pindah began the current period: it goes, and the one before is current again with its own day.
        // Before the magang is deleted, which the period names.
        const back = last.step === 'pindah' ? undefined : (await removeLatestPeriod(tx, r.id)).current
        if (last.step === 'mulai') await tx.delete(magang).where(eq(magang.id, m.id))
        else if (last.step === 'pindah') await tx.delete(magangPlaces).where(eq(magangPlaces.id, place.id))
        else await tx.update(magang).set({ endedOn: null, endedAs: null, updatedAt: new Date() }).where(eq(magang.id, m.id))
        // A Keluar student's sessions ended with the Keluar; they sign in again, so nothing comes back
        await recordAudit({
          actorId: actor.id, action: 'magang.undone', entityType: 'student', entityId: r.id,
          before: { status: p.status, statusSince: p.startedOn, statusReason: p.reason, ojtPartnerId: place.partnerId, supervisorId: m.supervisorId },
          // The place a Batalkan pindah deletes is kept here, its day included: nothing else remembers it
          after: { step: last.step, ...(back && { status: back.status, statusSince: back.startedOn }), ...(last.step === 'pindah' && { deletedPlace: { partnerId: place.partnerId, since: place.since } }) }, ip: actor.ip,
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
 * or the end of an ended magang (on its last place), fixed in place with no history line. The periods the magang began
 * follow the fixed date, between their neighbours: Training its Mulai, and the In house, Cuti or Keluar its end.
 */
export async function fixMagangPlace(placeId: string, patch: PlaceFix, actor: Actor): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const [owner] = await tx.select({ profileId: magang.studentProfileId }).from(magangPlaces).innerJoin(magang, eq(magang.id, magangPlaces.magangId)).where(eq(magangPlaces.id, placeId))
      if (!owner) throw placeNotFound()
      // The student first, as every magang write locks it; the place is read again after, since an undo may have removed it
      await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.id, owner.profileId)).for('no key update')
      if (isFinal((await currentPeriod(tx, owner.profileId)).status)) throw magangLocked()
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

      // Training began on Mulai, and the period its end began on its end
      const periods: { id: string; from: string | null; to: string }[] = []
      for (const period of await tx.select({ id: statusPeriods.id, status: statusPeriods.status, startedOn: statusPeriods.startedOn }).from(statusPeriods).where(eq(statusPeriods.magangId, m.id))) {
        const to = period.status === 'training' ? (first ? from : undefined) : endedOn
        if (to === undefined || to === period.startedOn) continue
        await fixPeriodStart(tx, period.id, to)
        periods.push({ id: period.id, from: period.startedOn, to })
      }

      await recordAudit({
        actorId: actor.id, action: 'magang.fixed', entityType: 'student', entityId: owner.profileId,
        before: { placeId, ...Object.fromEntries(keys.map((k) => [k, was[k]])) },
        after: { placeId, ...Object.fromEntries(keys.map((k) => [k, patch[k]])), ...(periods.length && { periods }) }, ip: actor.ip,
      }, tx)
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
