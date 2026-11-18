import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { syncKasir } from '../kasir/service.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { lockRounds } from './rounds.ts'
import { graduationRounds, wisudaEntries, wisudaStatus } from './schema.ts'

export const CloseResult = z.object({ graduated: z.number().int(), carried: z.number().int(), alumni: z.number().int() }).openapi('RoundCloseResult')

export const ClosePreview = z.object({
  terdaftar: z.number().int(),
  tidakIkut: z.number().int(),
  batal: z.number().int(),
  becomeAlumni: z.number().int(),
  keepAlumni: z.number().int(),
}).openapi('RoundClosePreview')

/** What closing would do, counted once for both the preview and the close so they cannot disagree. */
async function closingPlan(tx: DbOrTx, id: string) {
  const inRound = await tx
    .select({ profileId: wisudaStatus.studentProfileId, word: wisudaStatus.word, nim: students.nim, name: users.name, alumniStatus: studentProfiles.alumniStatus })
    .from(wisudaStatus)
    .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .where(eq(wisudaStatus.roundId, id))
  // Every Batal wisuda student is counted for the screen; only those with no Status alumni yet change
  const out = await tx
    .select({ profileId: wisudaStatus.studentProfileId, alumniStatus: studentProfiles.alumniStatus })
    .from(wisudaStatus)
    .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
    .where(eq(wisudaStatus.word, 'batal'))
  const becomeIds = [...inRound, ...out].filter((r) => !r.alumniStatus).map((r) => r.profileId)
  const counts: z.infer<typeof ClosePreview> = {
    terdaftar: inRound.filter((r) => r.word === 'terdaftar').length,
    tidakIkut: inRound.filter((r) => r.word === 'tidak_ikut').length,
    batal: out.length,
    becomeAlumni: becomeIds.length,
    keepAlumni: inRound.filter((r) => r.alumniStatus).length,
  }
  return { counts, becomeIds, inRound }
}

/** The numbers staff see before they confirm Tutup gelombang. */
export async function previewClose(id: string): Promise<z.infer<typeof ClosePreview>> {
  const [round] = await db.select().from(graduationRounds).where(eq(graduationRounds.id, id))
  if (!round) throw new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
  if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup')
  return (await closingPlan(db, id)).counts
}

/**
 * Tutup gelombang, after the ceremony, by the rule that stands until attendance closing replaces it: only when every
 * student is Terdaftar or Tidak ikut. Terdaftar become Hadir (Sudah diwisuda); Tidak ikut end as Tidak ikut with their
 * reason and wait for the next gelombang, keeping their fee tick. Every student of the gelombang, and every Batal wisuda
 * student, with no Status alumni yet becomes Alumni on the closing day.
 */
export async function closeRound(id: string, actor: Actor, now = new Date()): Promise<z.infer<typeof CloseResult>> {
  await syncKasir() // outside the transaction, which share-locks the rows the sync updates
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
    if (!round) throw new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
    if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup')
    // Closing is final: Terdaftar become Sudah diwisuda for good. Before the ceremony a student may still not turn up.
    if (!round.ceremonyAt || round.ceremonyAt.getTime() > now.getTime()) {
      throw new AppError(409, 'CEREMONY_NOT_PASSED', round.ceremonyAt ? 'Gelombang baru bisa ditutup setelah upacara wisuda berlangsung' : 'Isi dulu tanggal upacara wisuda. Gelombang baru bisa ditutup setelah upacaranya berlangsung.')
    }
    const { becomeIds, inRound } = await closingPlan(tx, id)
    // With the NIM, since names repeat
    const named = (word: string) => inRound.filter((r) => r.word === word).map((r) => `${r.name} (${r.nim})`).sort()
    const pending = named('belum_bayar')
    const unpaidTuition = named('belum_lunas')
    if (pending.length || unpaidTuition.length) {
      throw new AppError(409, 'ROUND_NOT_READY', 'Gelombang belum bisa ditutup: masih ada mahasiswa yang belum bayar biaya wisuda, atau biaya kuliahnya belum lunas', { pending, unpaidTuition })
    }

    const ids = (word: string) => inRound.filter((r) => r.word === word).map((r) => r.profileId)
    const graduates = ids('terdaftar')
    const skippers = ids('tidak_ikut')
    const entries = (profileIds: string[]) => and(eq(wisudaEntries.roundId, id), inArray(wisudaEntries.studentProfileId, profileIds))
    if (graduates.length) await tx.update(wisudaEntries).set({ outcome: 'hadir' }).where(entries(graduates))
    // Their reason stays on the entry
    if (skippers.length) await tx.update(wisudaEntries).set({ outcome: 'tidak_ikut' }).where(entries(skippers))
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
