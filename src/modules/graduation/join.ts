import type { DbOrTx } from '../../db/client.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { addPeriod, currentPeriod } from '../students/periods.ts'
import { currentRound } from './rounds.ts'
import { wisudaEntries, wisudaRecords } from './schema.ts'
import type { LulusVia } from './schema.ts'

/**
 * The open gelombang a Lulus student joins, or undefined to wait for the next one: the laporan day counts, on or before
 * the gelombang's Pendaftaran tutup, even when Lulus comes later (the owner, 2026-11-18). The upload's preview, becoming
 * Lulus and Ikutkan wisuda lagi all ask here.
 */
export async function joinableRound(tx: DbOrTx, laporanReceivedOn: string) {
  const round = await currentRound(tx)
  return round && laporanReceivedOn <= round.registrationClosesOn ? round : undefined
}

/**
 * The entry becomes Lulus on `on` (the day Luluskan was pressed, or the upload day when already lunas; never back-dated)
 * and gets its wisuda record, joining the open gelombang its laporan day allows (joinableRound). A Training entry's
 * magang has just ended with its laporan, so that end begins the Lulus period (ruling R2). `via` is the step that made it
 * Lulus, kept on the record so each Urungkan undoes only its own step (ruling R15). The caller holds the rounds lock and
 * then the entry's row, and has checked that the entry may become Lulus.
 */
export async function becomeLulus(tx: DbOrTx, profileId: string, on: string, laporanReceivedOn: string, via: LulusVia, actor: Actor): Promise<{ roundName: string | null }> {
  const was = await currentPeriod(tx, profileId)
  // `on` is the caller's today, so a fixed day a test gives isn't refused as one after the real today
  await addPeriod(tx, profileId, { status: 'lulus', startedOn: on, magangId: was.status === 'training' ? was.magangId : null }, on)
  const joined = await joinableRound(tx, laporanReceivedOn)
  await tx.insert(wisudaRecords).values({ studentProfileId: profileId, lulusVia: via })
  // A JavaScript moment, as every wisuda moment is, so an Urungkan that puts it back from the audit row matches to the millisecond
  if (joined) await tx.insert(wisudaEntries).values({ roundId: joined.id, studentProfileId: profileId, joinedAt: new Date() })
  await recordAudit({
    actorId: actor.id, action: 'student.lulus', entityType: 'student', entityId: profileId,
    before: { status: was.status, statusSince: was.startedOn }, after: { status: 'lulus', statusSince: on, roundId: joined?.id ?? null, via }, ip: actor.ip,
  }, tx)
  return { roundName: joined?.name ?? null }
}
