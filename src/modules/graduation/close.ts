import { eq, inArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { selectCandidates } from './candidates.ts'
import { lockRounds } from './rounds.ts'
import { graduationCandidates, graduationResults, graduationRounds } from './schema.ts'
import { tuitionLunas } from './status.ts'

export const CloseResult = z.object({ graduated: z.number().int(), carried: z.number().int() }).openapi('RoundCloseResult')

/**
 * Tutup gelombang, after the ceremony. Only when every student is Wisuda (with biaya kuliah still lunas) or Tidak ikut
 * with a reason. Wisuda become Sudah diwisuda; Tidak ikut go back to waiting for the next round, keeping their fee
 * tick. What each ended as is kept per round.
 */
export async function closeRound(id: string, actor: Actor): Promise<z.infer<typeof CloseResult>> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
    if (!round) throw new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
    if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup')
    const rows = await selectCandidates(tx).where(eq(graduationCandidates.roundId, id)).orderBy(graduationCandidates.createdAt).for('update', { of: graduationCandidates })
    // With the NIM, since names repeat
    const label = (r: (typeof rows)[number]) => `${r.name} (${r.nim})`
    const pending = rows.filter((r) => r.c.status === 'calon').map(label).sort()
    const unpaidTuition = rows.filter((r) => r.c.status === 'wisuda' && !tuitionLunas(r)).map(label).sort()
    if (pending.length || unpaidTuition.length) {
      throw new AppError(409, 'ROUND_NOT_READY', 'Gelombang belum bisa ditutup: masih ada mahasiswa yang belum Wisuda atau Tidak ikut, atau biaya kuliahnya belum lunas', { pending, unpaidTuition })
    }

    const graduates = rows.filter((r) => r.c.status === 'wisuda')
    const skippers = rows.filter((r) => r.c.status === 'tidak_ikut')
    if (rows.length) {
      await tx.insert(graduationResults).values([
        ...graduates.map((r) => ({ roundId: id, studentProfileId: r.c.studentProfileId, outcome: 'sudah_diwisuda' as const, reason: null })),
        ...skippers.map((r) => ({ roundId: id, studentProfileId: r.c.studentProfileId, outcome: 'tidak_ikut' as const, reason: r.c.reason })),
      ])
    }
    const now = new Date()
    if (graduates.length) await tx.update(graduationCandidates).set({ status: 'sudah_diwisuda', updatedAt: now }).where(inArray(graduationCandidates.id, graduates.map((r) => r.c.id)))
    // Their reason lives on in the round's results; as waiting candidates they carry none
    if (skippers.length) await tx.update(graduationCandidates).set({ status: 'calon', roundId: null, reason: null, updatedAt: now }).where(inArray(graduationCandidates.id, skippers.map((r) => r.c.id)))
    await tx.update(graduationRounds).set({ closedAt: now, updatedAt: now }).where(eq(graduationRounds.id, id))
    const result = { graduated: graduates.length, carried: skippers.length }
    await recordAudit({ actorId: actor.id, action: 'graduation.round_closed', entityType: 'graduation_round', entityId: id, after: { name: round.name, ...result }, ip: actor.ip }, tx)
    return result
  })
}
