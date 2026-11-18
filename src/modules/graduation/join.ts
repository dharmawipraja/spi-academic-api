import type { DbOrTx } from '../../db/client.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { addPeriod, currentPeriod } from '../students/periods.ts'
import { currentRound } from './rounds.ts'
import { graduationCandidates } from './schema.ts'
import type { LulusVia } from './schema.ts'

/**
 * The entry becomes Lulus on `on` (the day Luluskan was pressed, or the upload day when already lunas; never back-dated)
 * and gets its wisuda record. It joins the open gelombang when its laporan came in on or before that gelombang's
 * Pendaftaran tutup, even if `on` is later (the owner, 2026-11-18), and waits for the next one otherwise. A Training
 * entry's magang has just ended with its laporan, so that end begins the Lulus period (ruling R2). `via` is the step that
 * made it Lulus, kept on the record so each Urungkan undoes only its own step (ruling R15). The caller holds the rounds
 * lock and then the entry's row, and has checked that the entry may become Lulus.
 */
export async function becomeLulus(tx: DbOrTx, profileId: string, on: string, laporanReceivedOn: string, via: LulusVia, actor: Actor): Promise<{ roundName: string | null }> {
  const was = await currentPeriod(tx, profileId)
  // `on` is the caller's today, so a fixed day a test gives isn't refused as one after the real today
  await addPeriod(tx, profileId, { status: 'lulus', startedOn: on, magangId: was.status === 'training' ? was.magangId : null }, on)
  const round = await currentRound(tx)
  const joined = round && laporanReceivedOn <= round.registrationClosesOn ? round : undefined
  await tx.insert(graduationCandidates).values({ studentProfileId: profileId, lulusVia: via, roundId: joined?.id ?? null })
  await recordAudit({
    actorId: actor.id, action: 'student.lulus', entityType: 'student', entityId: profileId,
    before: { status: was.status, statusSince: was.startedOn }, after: { status: 'lulus', statusSince: on, roundId: joined?.id ?? null, via }, ip: actor.ip,
  }, tx)
  return { roundName: joined?.name ?? null }
}
