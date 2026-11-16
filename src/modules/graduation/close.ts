import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { syncKasir } from '../kasir/service.ts'
import { studentProfiles } from '../students/schema.ts'
import { selectCandidates } from './candidates.ts'
import { lockRounds } from './rounds.ts'
import { graduationCandidates, graduationResults, graduationRounds } from './schema.ts'
import { tuitionLunas } from './status.ts'

export const CloseResult = z.object({ graduated: z.number().int(), carried: z.number().int(), alumni: z.number().int() }).openapi('RoundCloseResult')

export const ClosePreview = z.object({
  wisuda: z.number().int(),
  tidakIkut: z.number().int(),
  keluarWisuda: z.number().int(),
  becomeAlumni: z.number().int(),
  keepAlumni: z.number().int(),
}).openapi('RoundClosePreview')

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

/** What closing would do, counted once for both the preview and the close so they cannot disagree. */
async function closingPlan(tx: Tx | typeof db, id: string) {
  const inRound = await tx
    .select({ profileId: graduationCandidates.studentProfileId, state: graduationCandidates.status, alumniStatus: studentProfiles.alumniStatus })
    .from(graduationCandidates)
    .innerJoin(studentProfiles, eq(studentProfiles.id, graduationCandidates.studentProfileId))
    .where(eq(graduationCandidates.roundId, id))
  // Every Keluar wisuda student is counted for the screen; only those with no Status alumni yet change
  const out = await tx
    .select({ profileId: graduationCandidates.studentProfileId, alumniStatus: studentProfiles.alumniStatus })
    .from(graduationCandidates)
    .innerJoin(studentProfiles, eq(studentProfiles.id, graduationCandidates.studentProfileId))
    .where(eq(graduationCandidates.status, 'dikeluarkan'))
  const becomeIds = [...inRound, ...out].filter((r) => !r.alumniStatus).map((r) => r.profileId)
  const counts: z.infer<typeof ClosePreview> = {
    wisuda: inRound.filter((r) => r.state === 'wisuda').length,
    tidakIkut: inRound.filter((r) => r.state === 'tidak_ikut').length,
    keluarWisuda: out.length,
    becomeAlumni: becomeIds.length,
    keepAlumni: inRound.filter((r) => r.alumniStatus).length,
  }
  return { counts, becomeIds }
}

/** The numbers staff see before they confirm Tutup gelombang. */
export async function previewClose(id: string): Promise<z.infer<typeof ClosePreview>> {
  await syncKasir()
  const [round] = await db.select().from(graduationRounds).where(eq(graduationRounds.id, id))
  if (!round) throw new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
  if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup')
  return (await closingPlan(db, id)).counts
}

/**
 * Tutup gelombang, after the ceremony. Only when every student is Wisuda (with biaya kuliah still lunas) or Tidak ikut
 * with a reason. Wisuda become Sudah diwisuda; Tidak ikut go back to waiting for the next round, keeping their fee
 * tick. What each ended as is kept per round. Every student of the round, and every Keluar wisuda student, with no
 * Status alumni yet becomes Alumni on the closing day.
 */
export async function closeRound(id: string, actor: Actor, now = new Date()): Promise<z.infer<typeof CloseResult>> {
  await syncKasir() // outside the transaction, which share-locks the rows the sync updates
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
    if (!round) throw new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
    if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup')
    // Closing is final: Wisuda become Sudah diwisuda for good. Before the ceremony a student may still not turn up.
    if (!round.ceremonyAt || round.ceremonyAt.getTime() > now.getTime()) {
      throw new AppError(409, 'CEREMONY_NOT_PASSED', round.ceremonyAt ? 'Gelombang baru bisa ditutup setelah upacara wisuda berlangsung' : 'Isi dulu tanggal upacara wisuda. Gelombang baru bisa ditutup setelah upacaranya berlangsung.')
    }
    const rows = await selectCandidates(tx).where(eq(graduationCandidates.roundId, id)).orderBy(graduationCandidates.createdAt).for('update', { of: graduationCandidates })
    // With the NIM, since names repeat
    const label = (r: (typeof rows)[number]) => `${r.name} (${r.nim})`
    const pending = rows.filter((r) => r.c.status === 'calon').map(label).sort()
    const unpaidTuition = rows.filter((r) => r.c.status === 'wisuda' && !tuitionLunas(r)).map(label).sort()
    if (pending.length || unpaidTuition.length) {
      throw new AppError(409, 'ROUND_NOT_READY', 'Gelombang belum bisa ditutup: masih ada mahasiswa yang belum Wisuda atau Tidak ikut, atau biaya kuliahnya belum lunas', { pending, unpaidTuition })
    }

    const { becomeIds } = await closingPlan(tx, id)
    const graduates = rows.filter((r) => r.c.status === 'wisuda')
    const skippers = rows.filter((r) => r.c.status === 'tidak_ikut')
    if (rows.length) {
      await tx.insert(graduationResults).values([
        ...graduates.map((r) => ({ roundId: id, studentProfileId: r.c.studentProfileId, outcome: 'sudah_diwisuda' as const, reason: null })),
        ...skippers.map((r) => ({ roundId: id, studentProfileId: r.c.studentProfileId, outcome: 'tidak_ikut' as const, reason: r.c.reason })),
      ])
    }
    if (graduates.length) await tx.update(graduationCandidates).set({ status: 'sudah_diwisuda', updatedAt: now }).where(inArray(graduationCandidates.id, graduates.map((r) => r.c.id)))
    // Their reason lives on in the round's results; as waiting candidates they carry none
    if (skippers.length) await tx.update(graduationCandidates).set({ status: 'calon', roundId: null, reason: null, updatedAt: now }).where(inArray(graduationCandidates.id, skippers.map((r) => r.c.id)))
    await tx.update(graduationRounds).set({ closedAt: now, updatedAt: now }).where(eq(graduationRounds.id, id))
    // Profiles are locked in id order, like every bulk change, so this can't cross one of them
    if (becomeIds.length) await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(inArray(studentProfiles.id, becomeIds)).orderBy(asc(studentProfiles.id)).for('no key update')
    // The WHERE re-checks the Status alumni, so one staff set a moment ago is never overwritten
    const alumniSince = witaDate(now)
    const placed = becomeIds.length
      ? await tx.update(studentProfiles).set({ alumniStatus: 'alumni', alumniSince, updatedAt: now }).where(and(inArray(studentProfiles.id, becomeIds), isNull(studentProfiles.alumniStatus))).returning({ id: studentProfiles.id })
      : []
    for (const p of placed) {
      await recordAudit({ actorId: actor.id, action: 'student.alumni_updated', entityType: 'student', entityId: p.id, before: { alumniStatus: null }, after: { alumniStatus: 'alumni', alumniSince, roundId: id }, ip: actor.ip }, tx)
    }
    const result = { graduated: graduates.length, carried: skippers.length, alumni: placed.length }
    await recordAudit({ actorId: actor.id, action: 'graduation.round_closed', entityType: 'graduation_round', entityId: id, after: { name: round.name, ...result }, ip: actor.ip }, tx)
    return result
  })
}
