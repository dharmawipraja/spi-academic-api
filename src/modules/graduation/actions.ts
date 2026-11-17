import { eq, inArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { Reason } from '../../lib/fields.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { syncKasir } from '../kasir/service.ts'
import type { AuditAction } from '../audit/service.ts'
import { alreadyGraduated, selectCandidates } from './candidates.ts'
import type { CandidateRow } from './candidates.ts'
import { currentRound, lockRounds } from './rounds.ts'
import { graduationCandidates } from './schema.ts'
import { tuitionLunas } from './status.ts'

const Ids = z.array(z.uuid()).min(1).max(500).refine((ids) => new Set(ids).size === ids.length, 'Id tidak boleh ganda')
export { Reason }

export const CandidateAction = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['tandai_bayar', 'tandai_belum_bayar', 'tetapkan_wisuda', 'batalkan_wisuda', 'batalkan_tidak_ikut']), ids: Ids }).strict(),
  z.object({ action: z.literal('tidak_ikut'), ids: Ids, reason: Reason }).strict(),
]).openapi('CandidateAction')
export type CandidateAction = z.infer<typeof CandidateAction>

export const SkipReason = z.enum(['BIAYA_KULIAH_BELUM_LUNAS', 'BIAYA_WISUDA_BELUM', 'TIDAK_DI_GELOMBANG_INI', 'STATUS_TIDAK_SESUAI'])
export const ActionResult = z.object({
  updated: z.number().int(),
  skipped: z.array(z.object({ id: z.string(), name: z.string(), nim: z.string(), reason: SkipReason })),
}).openapi('CandidateActionResult')
export type ActionResult = z.infer<typeof ActionResult>

const AUDIT: Record<CandidateAction['action'], AuditAction> = {
  tandai_bayar: 'graduation.fee_paid',
  tandai_belum_bayar: 'graduation.fee_unpaid',
  tetapkan_wisuda: 'graduation.wisuda_set',
  batalkan_wisuda: 'graduation.wisuda_cancelled',
  tidak_ikut: 'graduation.tidak_ikut',
  batalkan_tidak_ikut: 'graduation.tidak_ikut_cancelled',
}

type Change = Partial<typeof graduationCandidates.$inferInsert>

// What one action does to one candidate: the change to write, nothing (already so), or why it's skipped
function decide(body: CandidateAction, row: CandidateRow, actorId: string | null): Change | null | z.infer<typeof SkipReason> {
  const { c } = row
  switch (body.action) {
    case 'tandai_bayar':
      if (c.status !== 'calon') return 'STATUS_TIDAK_SESUAI'
      return c.feePaidAt ? null : { feePaidAt: new Date(), feePaidById: actorId }
    case 'tandai_belum_bayar':
      if (c.status !== 'calon') return 'STATUS_TIDAK_SESUAI'
      return c.feePaidAt ? { feePaidAt: null, feePaidById: null } : null
    case 'tetapkan_wisuda':
      if (c.status !== 'calon') return 'STATUS_TIDAK_SESUAI'
      // Biaya kuliah comes first: the owner's rule with no exceptions
      if (!tuitionLunas(row)) return 'BIAYA_KULIAH_BELUM_LUNAS'
      if (!c.feePaidAt) return 'BIAYA_WISUDA_BELUM'
      return { status: 'wisuda' }
    case 'batalkan_wisuda':
      return c.status === 'wisuda' ? { status: 'calon' } : 'STATUS_TIDAK_SESUAI'
    case 'tidak_ikut':
      return c.status === 'calon' || c.status === 'wisuda' ? { status: 'tidak_ikut', reason: body.reason } : 'STATUS_TIDAK_SESUAI'
    case 'batalkan_tidak_ikut':
      return c.status === 'tidak_ikut' ? { status: 'calon', reason: null } : 'STATUS_TIDAK_SESUAI'
  }
}

/**
 * Applies one action to the ticked candidates of the open round, one by one: those it fits change, the rest come back
 * in `skipped` with the reason. The fee tick also works for students waiting for the next round, since it carries over.
 */
export async function applyAction(body: CandidateAction, actor: Actor): Promise<ActionResult> {
  // Before the transaction, which share-locks student rows the sync updates; a false answer leaves the copy to decide
  if (body.action === 'tetapkan_wisuda') await syncKasir()
  return db.transaction(async (tx) => {
    // The rounds lock first, like closing a round: the two then never hold rows the other is waiting for
    await lockRounds(tx)
    const round = await currentRound(tx)
    const rows = await selectCandidates(tx).where(inArray(graduationCandidates.id, body.ids)).for('update', { of: graduationCandidates })
    const byId = new Map(rows.map((r) => [r.c.id, r]))
    const feeAction = body.action === 'tandai_bayar' || body.action === 'tandai_belum_bayar'
    const result: ActionResult = { updated: 0, skipped: [] }
    for (const id of body.ids) {
      const row = byId.get(id)
      const inRound = !!row && !!round && row.c.roundId === round.id
      const waiting = !!row && row.c.roundId === null && row.c.status === 'calon'
      if (!row || !(inRound || (feeAction && waiting))) {
        result.skipped.push({ id, name: row?.name ?? '', nim: row?.nim ?? '', reason: 'TIDAK_DI_GELOMBANG_INI' })
        continue
      }
      const change = decide(body, row, actor.id)
      if (typeof change === 'string') {
        result.skipped.push({ id, name: row.name, nim: row.nim, reason: change })
        continue
      }
      if (!change) continue
      await tx.update(graduationCandidates).set({ ...change, updatedAt: new Date() }).where(eq(graduationCandidates.id, id))
      const before = { status: row.c.status, feePaid: row.c.feePaidAt !== null, reason: row.c.reason }
      const after = {
        status: change.status ?? before.status,
        feePaid: 'feePaidAt' in change ? change.feePaidAt !== null : before.feePaid,
        reason: 'reason' in change ? change.reason : before.reason,
        nim: row.nim,
      }
      await recordAudit({ actorId: actor.id, action: AUDIT[body.action], entityType: 'graduation_candidate', entityId: id, before, after, ip: actor.ip }, tx)
      result.updated++
    }
    return result
  })
}

/** Keluarkan dari wisuda: out of the current round and every later one, until a laporan is uploaded again */
export async function removeCandidate(id: string, reason: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    const [c] = await tx.select().from(graduationCandidates).where(eq(graduationCandidates.id, id)).for('update')
    if (!c) throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Data wisuda mahasiswa tidak ditemukan')
    if (c.status === 'sudah_diwisuda') throw alreadyGraduated()
    await tx.update(graduationCandidates).set({ status: 'dikeluarkan', roundId: null, removedFromRoundId: c.roundId, reason, updatedAt: new Date() }).where(eq(graduationCandidates.id, id))
    await recordAudit({ actorId: actor.id, action: 'graduation.removed', entityType: 'graduation_candidate', entityId: id, before: { status: c.status, roundId: c.roundId }, after: { status: 'dikeluarkan', reason }, ip: actor.ip }, tx)
  })
}

/**
 * Batalkan keluar wisuda, for a student taken out by a wrong click: back to Bisa wisuda with the fee tick they had, and
 * back where they were. Into the round they were taken out of while it is still open (even past its deadline), otherwise
 * as a new upload is placed: the open round while its deadline hasn't passed, else waiting for the next one.
 */
export async function restoreCandidate(studentProfileId: string, actor: Actor): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRounds(tx)
    const [c] = await tx.select().from(graduationCandidates).where(eq(graduationCandidates.studentProfileId, studentProfileId)).for('update')
    if (!c) throw new AppError(404, 'CANDIDATE_NOT_FOUND', 'Data wisuda mahasiswa tidak ditemukan')
    if (c.status !== 'dikeluarkan') throw new AppError(409, 'NOT_REMOVED', 'Mahasiswa ini tidak berstatus Keluar wisuda')
    const round = await currentRound(tx)
    const roundId = round && (round.id === c.removedFromRoundId || witaDate(new Date()) <= round.paymentDeadline) ? round.id : null
    await tx.update(graduationCandidates).set({ status: 'calon', roundId, removedFromRoundId: null, reason: null, updatedAt: new Date() }).where(eq(graduationCandidates.id, c.id))
    await recordAudit({ actorId: actor.id, action: 'graduation.removal_cancelled', entityType: 'graduation_candidate', entityId: c.id, before: { status: 'dikeluarkan', reason: c.reason }, after: { status: 'calon', roundId }, ip: actor.ip }, tx)
  })
}
