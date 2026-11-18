import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { pgError } from '../../lib/db-errors.ts'
import { AppError } from '../../lib/errors.ts'
import { witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { graduationCandidates, graduationResults, graduationRounds } from './schema.ts'

export const RoundInput = z.object({
  name: z.string().trim().min(1).max(100),
  registrationClosesOn: z.iso.date(),
  paymentInstructions: z.string().trim().min(1).max(2000),
  ceremonyAt: z.iso.datetime({ offset: true }).nullable(),
  location: z.string().trim().min(1).max(200).nullable(),
}).strict().openapi('RoundInput')
export type RoundInput = z.infer<typeof RoundInput>

const Count = z.number().int()
export const RoundSummary = RoundInput.extend({
  id: z.string(),
  closedAt: z.string().nullable(),
  phase: z.enum(['pendaftaran', 'menunggu_wisuda', 'selesai']),
  counts: z.object({ belumBayar: Count, sudahBayar: Count, wisuda: Count, tidakIkut: Count, sudahDiwisuda: Count }),
}).openapi('RoundSummary')
export type RoundSummary = z.infer<typeof RoundSummary>

export const RoundList = z.object({ rounds: z.array(RoundSummary), waiting: Count }).openapi('RoundList')

type Round = typeof graduationRounds.$inferSelect

const notFound = () => new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan')
const stillOpen = () => new AppError(409, 'ROUND_STILL_OPEN', 'Masih ada gelombang yang belum ditutup')
const closedRound = () => new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup: hanya nama, waktu dan tempat upacaranya yang masih bisa diubah')
const nameTaken = () => new AppError(409, 'ROUND_NAME_TAKEN', 'Nama gelombang sudah dipakai')

const mapPgError = (err: unknown): unknown => {
  const { code, constraint } = pgError(err)
  if (code !== '23505') return err
  if (constraint === 'graduation_rounds_one_open') return stillOpen()
  if (constraint === 'graduation_rounds_name_unique') return nameTaken()
  return err
}

// Opening, closing and moving a round's Pendaftaran tutup, and placing a new Lulus student, all take this lock, so a
// Lulus can't slip past a round being opened (and wait for the whole round) or land in one being closed
export const lockRounds = (tx: DbOrTx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('graduation_rounds'))`)

export const currentRound = async (tx: DbOrTx = db): Promise<Round | undefined> =>
  (await tx.select().from(graduationRounds).where(isNull(graduationRounds.closedAt)))[0]

// Students waiting for the next round: in no round, and not taken out of wisuda
export const waitingCandidates = and(isNull(graduationCandidates.roundId), eq(graduationCandidates.status, 'calon'))!

const phaseOf = (r: Round, now: Date): RoundSummary['phase'] =>
  r.closedAt ? 'selesai' : witaDate(now) > r.registrationClosesOn ? 'menunggu_wisuda' : 'pendaftaran'

async function summaries(where: SQL | undefined, now: Date, tx: DbOrTx): Promise<RoundSummary[]> {
  const rounds = await tx.select().from(graduationRounds).where(where).orderBy(sql`${graduationRounds.closedAt} is null desc`, desc(graduationRounds.registrationClosesOn))
  if (!rounds.length) return []
  // An open round counts its candidates as they stand; a closed one counts what they ended as
  const live = await tx
    .select({ roundId: graduationCandidates.roundId, status: graduationCandidates.status, paid: sql<boolean>`${graduationCandidates.feePaidAt} is not null`, n: sql<number>`count(*)`.mapWith(Number) })
    .from(graduationCandidates)
    .groupBy(graduationCandidates.roundId, graduationCandidates.status, sql`${graduationCandidates.feePaidAt} is not null`)
  const ended = await tx
    .select({ roundId: graduationResults.roundId, outcome: graduationResults.outcome, n: sql<number>`count(*)`.mapWith(Number) })
    .from(graduationResults)
    .groupBy(graduationResults.roundId, graduationResults.outcome)
  return rounds.map((r) => {
    const mine = live.filter((c) => c.roundId === r.id)
    const sum = (match: (c: (typeof live)[number]) => boolean) => mine.filter(match).reduce((a, c) => a + c.n, 0)
    const result = (outcome: 'sudah_diwisuda' | 'tidak_ikut') => ended.find((e) => e.roundId === r.id && e.outcome === outcome)?.n ?? 0
    return {
      id: r.id,
      name: r.name,
      registrationClosesOn: r.registrationClosesOn,
      paymentInstructions: r.paymentInstructions,
      ceremonyAt: r.ceremonyAt?.toISOString() ?? null,
      location: r.location,
      closedAt: r.closedAt?.toISOString() ?? null,
      phase: phaseOf(r, now),
      counts: r.closedAt
        ? { belumBayar: 0, sudahBayar: 0, wisuda: 0, tidakIkut: result('tidak_ikut'), sudahDiwisuda: result('sudah_diwisuda') }
        : {
            belumBayar: sum((c) => c.status === 'calon' && !c.paid),
            sudahBayar: sum((c) => c.status === 'calon' && c.paid),
            wisuda: sum((c) => c.status === 'wisuda'),
            tidakIkut: sum((c) => c.status === 'tidak_ikut'),
            sudahDiwisuda: 0,
          },
    }
  })
}

const summaryOf = async (id: string, tx: DbOrTx = db, now = new Date()) => (await summaries(eq(graduationRounds.id, id), now, tx))[0]

/** Open round first, then the rest newest first, plus how many students wait for the next round */
export async function listRounds(now = new Date()): Promise<z.infer<typeof RoundList>> {
  const [rounds, [{ waiting }]] = await Promise.all([
    summaries(undefined, now, db),
    db.select({ waiting: sql<number>`count(*)`.mapWith(Number) }).from(graduationCandidates).where(waitingCandidates),
  ])
  return { rounds, waiting }
}

/** Opens a round and brings in everyone waiting for one. Only when every other round is closed. */
export async function createRound(input: RoundInput, actor: Actor): Promise<RoundSummary> {
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      if (await currentRound(tx)) throw stillOpen()
      const [round] = await tx
        .insert(graduationRounds)
        .values({ ...input, ceremonyAt: input.ceremonyAt ? new Date(input.ceremonyAt) : null })
        .returning({ id: graduationRounds.id })
      await tx.update(graduationCandidates).set({ roundId: round.id, updatedAt: new Date() }).where(waitingCandidates)
      await recordAudit({ actorId: actor.id, action: 'graduation.round_created', entityType: 'graduation_round', entityId: round.id, after: input, ip: actor.ip }, tx)
      return (await summaryOf(round.id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

// How many waiting students a later Pendaftaran tutup took in, so staff are told who changed round
export const RoundUpdated = RoundSummary.extend({ joined: z.number().int() }).openapi('RoundUpdated')
export type RoundUpdated = z.infer<typeof RoundUpdated>

export async function updateRound(id: string, patch: Partial<RoundInput>, actor: Actor, now = new Date()): Promise<RoundUpdated> {
  try {
    return await db.transaction(async (tx) => {
      await lockRounds(tx)
      const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
      if (!round) throw notFound()
      const current: RoundInput = { name: round.name, registrationClosesOn: round.registrationClosesOn, paymentInstructions: round.paymentInstructions, ceremonyAt: round.ceremonyAt?.toISOString() ?? null, location: round.location }
      // The ceremony time compares as a moment, so the same time written with another offset isn't an edit
      const same = (k: keyof RoundInput) =>
        k === 'ceremonyAt' ? (patch.ceremonyAt ? new Date(patch.ceremonyAt).getTime() : null) === (current.ceremonyAt ? new Date(current.ceremonyAt).getTime() : null) : patch[k] === current[k]
      const keys = (Object.keys(patch) as (keyof RoundInput)[]).filter((k) => patch[k] !== undefined && !same(k))
      // A closed round keeps its students and its Pendaftaran tutup; its name and the ceremony's time and place can still be corrected
      if (round.closedAt && keys.some((k) => k === 'registrationClosesOn' || k === 'paymentInstructions')) throw closedRound()
      let joined = 0
      if (keys.length) {
        const next = { ...current, ...patch }
        await tx
          .update(graduationRounds)
          .set({ ...Object.fromEntries(keys.map((k) => [k, next[k]])), ...(keys.includes('ceremonyAt') ? { ceremonyAt: next.ceremonyAt ? new Date(next.ceremonyAt) : null } : {}), updatedAt: new Date() })
          .where(eq(graduationRounds.id, id))
        // While a round is open, everyone waiting became Lulus after its old Pendaftaran tutup (carry-overs joined when it
        // opened). A later Pendaftaran tutup that hasn't passed takes them in, as if they had been on time.
        if (keys.includes('registrationClosesOn') && witaDate(now) <= next.registrationClosesOn) {
          joined = (await tx.update(graduationCandidates).set({ roundId: id, updatedAt: new Date() }).where(waitingCandidates).returning({ id: graduationCandidates.id })).length
        }
        const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
        const after = { ...Object.fromEntries(keys.map((k) => [k, next[k]])), ...(keys.includes('registrationClosesOn') ? { joined } : {}) }
        await recordAudit({ actorId: actor.id, action: 'graduation.round_updated', entityType: 'graduation_round', entityId: id, before, after, ip: actor.ip }, tx)
      }
      return { ...(await summaryOf(id, tx))!, joined }
    })
  } catch (err) {
    throw mapPgError(err)
  }
}
