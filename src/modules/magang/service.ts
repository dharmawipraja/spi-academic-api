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
import { assertLecturer, mapPgError } from '../students/service.ts'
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
  // A day before Mulai fails magang_dates_order, which mapPgError answers as BEFORE_MAGANG_START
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
