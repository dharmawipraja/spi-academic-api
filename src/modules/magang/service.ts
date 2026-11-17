import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { assertPartner } from '../partners/service.ts'
import { targets } from '../students/bulk.ts'
import type { BulkTarget } from '../students/bulk.ts'
import { studentProfiles } from '../students/schema.ts'
import { assertLecturer, beforeMagangStart, mapPgError } from '../students/service.ts'
import { magang, magangPlaces } from './schema.ts'

// Why a student a bulk magang action reached was left as they were
export const MagangSkip = z.object({
  nim: z.string(),
  name: z.string(),
  reason: z.enum(['BUKAN_IN_HOUSE', 'TIDAK_SEDANG_MAGANG', 'TANGGAL_PINDAH', 'TEMPAT_SAMA', 'TANGGAL_SELESAI']),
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

/** A Training student going Cuti or Keluar: the ongoing magang ends as Berhenti on the status day */
export async function endMagangForStatus(tx: DbOrTx, profileId: string, on: string): Promise<void> {
  // A day before Mulai fails magang_dates_order, which mapPgError answers as BEFORE_MAGANG_START; a day before the
  // current place began is the same refusal, which only this check can make (the place is in another table)
  const [late] = await tx.select({ since: sql<string | null>`max(${magangPlaces.since})` }).from(magangPlaces).innerJoin(magang, eq(magang.id, magangPlaces.magangId))
    .where(and(eq(magang.studentProfileId, profileId), isNull(magang.endedAs)))
  if (late?.since && on < late.since) throw beforeMagangStart()
  await tx.update(magang).set({ endedOn: on, endedAs: 'berhenti', updatedAt: new Date() }).where(and(eq(magang.studentProfileId, profileId), isNull(magang.endedAs)))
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
 * Pindah tempat: a new place from `on` (today when left out), optionally under a new pembimbing; the student stays Training.
 * With `supervisorOf`, only that dosen's Training students are in scope and the rest are dropped without a word, so a dosen
 * is never told another dosen's student's NIM or name.
 */
export async function moveMagang(
  target: BulkTarget, input: { ojtPartnerId: string; on?: string; supervisorId?: string }, actor: Actor, supervisorOf?: string,
): Promise<MagangBulkResult> {
  const on = input.on ?? witaDate(new Date())
  try {
    return await db.transaction(async (tx) => {
      await assertPartner(tx, input.ojtPartnerId)
      if (input.supervisorId) await assertLecturer(tx, input.supervisorId)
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
        if (input.supervisorId) await tx.update(magang).set({ supervisorId: input.supervisorId, updatedAt: new Date() }).where(eq(magang.id, c.id))
        await recordAudit({
          actorId: actor.id, action: 'magang.moved', entityType: 'student', entityId: r.id,
          before: { ojtPartnerId: c.partnerId, supervisorId: c.supervisorId },
          after: { ojtPartnerId: input.ojtPartnerId, supervisorId: input.supervisorId ?? c.supervisorId, since: on }, ip: actor.ip,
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
