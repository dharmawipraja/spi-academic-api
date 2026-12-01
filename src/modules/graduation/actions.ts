import { and, asc, eq, inArray } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { Reason } from '../../lib/fields.ts'
import { Skip, skipOf } from '../../lib/skip.ts'
import type { Actor } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { recordAudit } from '../audit/service.ts'
import { users } from '../auth/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { joinableRound } from './join.ts'
import { currentRound, lockRounds } from './rounds.ts'
import { wisudaEntries, wisudaRecords, wisudaStatus } from './schema.ts'
import { laporanDayOf } from './words.ts'

const unique = (ids: string[]) => new Set(ids).size === ids.length
const Ids = z.array(z.uuid()).min(1).max(500).refine(unique, 'Mahasiswa yang sama dipilih dua kali.')
export { Reason }

// The wisuda actions (spec 2026-11-18 §6.3), on wisuda record ids: Tandai sudah bayar, Hapus tanda bayar, Tidak ikut,
// Ikutkan gelombang ini, Batal wisuda and Ikutkan wisuda lagi
export const WISUDA_ACTIONS = ['tandai_bayar', 'hapus_tanda_bayar', 'tidak_ikut', 'ikutkan_gelombang', 'batal', 'ikutkan_wisuda'] as const
type WisudaAction = (typeof WISUDA_ACTIONS)[number]
export const CandidateAction = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['tandai_bayar', 'hapus_tanda_bayar', 'ikutkan_gelombang', 'ikutkan_wisuda']), ids: Ids }).strict(),
  z.object({ action: z.enum(['tidak_ikut', 'batal']), ids: Ids, reason: Reason }).strict(),
]).openapi('CandidateAction')
export type CandidateAction = z.infer<typeof CandidateAction>

// changedIds: the records changed. undo: one audit row id per changed student, which Urungkan sends back.
export const ActionResult = z.object({
  changed: z.number().int(),
  changedIds: z.array(z.string()),
  undo: z.array(z.string()),
  skipped: z.array(Skip),
}).openapi('CandidateActionResult')
export type ActionResult = z.infer<typeof ActionResult>

export const UndoBody = z.object({ auditIds: z.array(z.string().regex(/^\d{1,15}$/)).min(1).max(500).refine(unique, 'Langkah yang sama dikirim dua kali.') }).strict().openapi('CandidateUndoBody')

// What the actions change: the record's facts and its entry in the open gelombang (roundId null: none). Moments are ISO
// strings, as the audit row keeps them, and always come from a JavaScript Date, so putting one back matches to the millisecond.
type State = { feePaidAt: string | null; batalReason: string | null; batalAt: string | null; roundId: string | null; joinedAt: string | null; tidakIkutReason: string | null }
const KEYS = ['roundId', 'feePaidAt', 'batalReason', 'batalAt', 'joinedAt', 'tidakIkutReason'] as const

const iso = (d: Date | null) => d?.toISOString() ?? null
const date = (s: string | null) => (s === null ? null : new Date(s))
const BERUBAH = 'Data sudah berubah sejak itu; muat ulang lalu cek lagi.'
// No name or NIM: with the record gone, nothing in the step names the student
const WISUDA_DIHAPUS = 'Data wisudanya sudah dihapus (Urungkan lulus atau Urungkan unggah laporan), jadi langkah ini tidak diurungkan. Tidak ada yang diubah.'
const SUDAH_DIWISUDA = 'Sudah diwisuda. Bila kehadirannya salah, perbaiki lewat Koreksi kehadiran.'

/**
 * The records, locked, with what the rules read. The lock comes first and the read second: a lock that waited doesn't
 * read joined rows again, and the word is worked out from several tables.
 */
async function load(tx: DbOrTx, ids: string[]) {
  if (!ids.length) return []
  await tx.select({ id: wisudaRecords.id }).from(wisudaRecords).where(inArray(wisudaRecords.id, ids)).orderBy(asc(wisudaRecords.id)).for('update')
  return tx
    .select({
      id: wisudaRecords.id, profileId: wisudaRecords.studentProfileId, nim: students.nim, name: users.name, word: wisudaStatus.word,
      feePaidAt: wisudaRecords.feePaidAt, batalReason: wisudaRecords.batalReason, batalAt: wisudaRecords.batalAt,
      roundId: wisudaEntries.roundId, joinedAt: wisudaEntries.joinedAt, tidakIkutReason: wisudaEntries.tidakIkutReason,
      // The day that decides the gelombang: the tugas akhir's for D3, else the laporan's
      finalReceivedOn: latestMagang.finalReceivedOn,
    })
    .from(wisudaRecords)
    .innerJoin(wisudaStatus, eq(wisudaStatus.recordId, wisudaRecords.id))
    .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaRecords.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .leftJoin(wisudaEntries, and(eq(wisudaEntries.roundId, wisudaStatus.roundId), eq(wisudaEntries.studentProfileId, wisudaRecords.studentProfileId)))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, wisudaRecords.studentProfileId))
    .where(inArray(wisudaRecords.id, ids))
}
type Row = Awaited<ReturnType<typeof load>>[number]

const stateOf = (r: Row): State => ({
  feePaidAt: iso(r.feePaidAt), batalReason: r.batalReason, batalAt: iso(r.batalAt), roundId: r.roundId, joinedAt: iso(r.joinedAt), tidakIkutReason: r.tidakIkutReason,
})

// The audit row's before and after: the fields that changed, plus the gelombang entry they apply to, so an Urungkan after
// the student left or joined a gelombang finds the row changed
function changes(from: State, to: State): [Partial<State>, Partial<State>] {
  const keys = KEYS.filter((k) => k === 'roundId' || from[k] !== to[k])
  return [Object.fromEntries(keys.map((k) => [k, from[k]])), Object.fromEntries(keys.map((k) => [k, to[k]]))]
}

async function write(tx: DbOrTx, r: Row, from: State, to: State) {
  await tx.update(wisudaRecords).set({ feePaidAt: date(to.feePaidAt), batalReason: to.batalReason, batalAt: date(to.batalAt), updatedAt: new Date() }).where(eq(wisudaRecords.id, r.id))
  const entry = (roundId: string) => and(eq(wisudaEntries.roundId, roundId), eq(wisudaEntries.studentProfileId, r.profileId))
  if (from.roundId && from.roundId !== to.roundId) await tx.delete(wisudaEntries).where(entry(from.roundId))
  if (to.roundId && from.roundId !== to.roundId) {
    await tx.insert(wisudaEntries).values({ roundId: to.roundId, studentProfileId: r.profileId, joinedAt: date(to.joinedAt)!, tidakIkutReason: to.tidakIkutReason })
  } else if (to.roundId && from.tidakIkutReason !== to.tidakIkutReason) {
    await tx.update(wisudaEntries).set({ tidakIkutReason: to.tidakIkutReason }).where(entry(to.roundId))
  }
}

const WAITING: Record<'tandai_bayar' | 'tidak_ikut' | 'ikutkan_gelombang', string> = {
  tandai_bayar: 'Menunggu gelombang wisuda berikutnya. Tandai sudah bayar setelah ia masuk gelombang yang dibuka.',
  tidak_ikut: 'Menunggu gelombang wisuda berikutnya. Catat Tidak ikut setelah ia masuk gelombang yang dibuka.',
  ikutkan_gelombang: 'Menunggu gelombang wisuda berikutnya. Ia ikut otomatis saat gelombang baru dibuka.',
}

/**
 * Why the action leaves this student as they are, or null when it fits (spec §6.3): the one rule the bulk bar, the
 * student's own actions and the API share. Each skip says what to do next (G-18).
 */
function skipFor(action: WisudaAction, r: Row): Skip | null {
  const skip = (reason: string, message: string) => skipOf(r, reason, message)
  const { word } = r
  if (word === 'sudah_diwisuda') return skip('SUDAH_DIWISUDA', SUDAH_DIWISUDA)
  switch (action) {
    // Any state before Sudah diwisuda (G-8), a waiting student's too (G-32)
    case 'hapus_tanda_bayar': return r.feePaidAt ? null : skip('BELUM_BAYAR', 'Biaya wisudanya belum ditandai dibayar. Tidak ada yang diubah.')
    // A second Batal is nothing to do (G-9)
    case 'batal': return word === 'batal' ? skip('SUDAH_BATAL', 'Sudah Batal wisuda. Tidak ada yang diubah.') : null
    case 'ikutkan_wisuda': return word === 'batal' ? null : skip('BUKAN_BATAL', 'Tidak sedang Batal wisuda. Tidak ada yang diubah.')
  }
  // The rest act in the open gelombang only: the payment instructions belong to it
  if (word === 'batal') return skip('BATAL_WISUDA', 'Sedang Batal wisuda. Pilih Ikutkan wisuda lagi dulu.')
  if (word === 'menunggu') return skip('MENUNGGU_GELOMBANG', WAITING[action])
  switch (action) {
    // In the open gelombang with no tick, Tidak ikut too: the tick records money that came in (G-6)
    case 'tandai_bayar':
      return r.feePaidAt ? skip('SUDAH_BAYAR', 'Biaya wisudanya sudah ditandai dibayar. Tidak ada yang diubah.') : null
    // A new reason goes through Ikutkan gelombang ini, then Tidak ikut again
    case 'tidak_ikut':
      return word === 'tidak_ikut' ? skip('SEDANG_TIDAK_IKUT', 'Sedang Tidak ikut. Pilih Ikutkan gelombang ini dulu.') : null
    case 'ikutkan_gelombang':
      return word === 'tidak_ikut' ? null : skip('BUKAN_TIDAK_IKUT', 'Sudah ikut gelombang ini. Tidak ada yang diubah.')
  }
}

async function next(tx: DbOrTx, body: CandidateAction, s: State, r: Row, now: string): Promise<State> {
  switch (body.action) {
    case 'tandai_bayar': return { ...s, feePaidAt: now }
    case 'hapus_tanda_bayar': return { ...s, feePaidAt: null }
    case 'tidak_ikut': return { ...s, tidakIkutReason: body.reason }
    case 'ikutkan_gelombang': return { ...s, tidakIkutReason: null }
    // Out of the open gelombang: a Batal student never joins one (its Tidak ikut reason stays in the audit row)
    case 'batal': return { ...s, batalReason: body.reason, batalAt: now, roundId: null, joinedAt: null, tidakIkutReason: null }
    case 'ikutkan_wisuda': {
      // Joins like a fresh Lulus: by its laporan day, which every Lulus has (src/db/invariants.ts)
      const round = await joinableRound(tx, laporanDayOf(r.finalReceivedOn, r))
      return { ...s, batalReason: null, batalAt: null, roundId: round?.id ?? null, joinedAt: round ? now : null }
    }
  }
}

const notFound = (id: string): Skip => ({ id, nim: '', name: '', reason: 'TIDAK_DITEMUKAN', message: 'Data wisudanya tidak ditemukan. Muat ulang halaman, lalu coba lagi.' })

/**
 * One wisuda action on the ticked students: those it fits change, each with its own audit row (before and after of what
 * changed, which Urungkan puts back); the rest are skipped and named. The rounds lock comes first, as in every wisuda
 * write, so closing a gelombang or a Lulus can't cross it.
 */
export async function applyAction(body: CandidateAction, actor: Actor): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const rows = new Map((await load(tx, body.ids)).map((r) => [r.id, r]))
    const now = new Date().toISOString()
    const result: ActionResult = { changed: 0, changedIds: [], undo: [], skipped: [] }
    for (const id of body.ids) {
      const r = rows.get(id)
      const skip = r ? skipFor(body.action, r) : notFound(id)
      if (!r || skip) {
        result.skipped.push(skip!)
        continue
      }
      const from = stateOf(r)
      const to = await next(tx, body, from, r, now)
      await write(tx, r, from, to)
      const [before, after] = changes(from, to)
      result.undo.push(String(await recordAudit({ actorId: actor.id, action: `graduation.${body.action}`, entityType: 'wisuda_record', entityId: id, before, after, ip: actor.ip }, tx)))
      result.changedIds.push(id)
    }
    result.changed = result.changedIds.length
    return result
  })
}

const ACTION_AUDITS = WISUDA_ACTIONS.map((a) => `graduation.${a}`)

/**
 * Urungkan of wisuda actions, by the audit rows they returned, newest first: each student's row goes back to `before`
 * only while what the step changed still equals its `after`, and a gelombang it puts them back in is still open.
 * Otherwise the student is skipped (LANGKAH_BERUBAH), and a Sudah diwisuda student always is (SUDAH_DIWISUDA). Only a
 * wisuda action's own row is taken: an id that names none names no student either, so the request is refused whole. A
 * student back from Batal wisuda who was waiting joins the open gelombang their laporan day allows. The result counts
 * students, as every bulk result does: each changed record once, and a skip by its record id. A student some step changed
 * is never also a skip, whatever other step of theirs was stale.
 */
export async function undoActions(body: z.infer<typeof UndoBody>, actor: Actor): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const ids = body.auditIds.map(Number).sort((a, b) => b - a)
    const logs = new Map((await tx.select().from(auditLogs)
      .where(and(inArray(auditLogs.id, ids), eq(auditLogs.entityType, 'wisuda_record'), inArray(auditLogs.action, ACTION_AUDITS)))).map((l) => [l.id, l]))
    if (logs.size !== ids.length) throw new AppError(404, 'LANGKAH_TIDAK_DITEMUKAN', 'Langkah wisuda yang mau diurungkan tidak ditemukan. Muat ulang halaman, lalu coba lagi.')
    const rows = new Map((await load(tx, [...new Set([...logs.values()].map((l) => l.entityId!))])).map((r) => [r.id, r]))
    const open = await currentRound(tx)
    const result: ActionResult = { changed: 0, changedIds: [], undo: [], skipped: [] }
    const changed = new Set<string>()
    // One skip per student, under the record id the screen sent the action with
    const skip = (k: Skip) => { if (!result.skipped.some((x) => x.id === k.id)) result.skipped.push(k) }
    for (const auditId of ids) {
      const log = logs.get(auditId)!
      const r = rows.get(log.entityId!)
      // The record is gone (Urungkan lulus or Urungkan unggah laporan took it)
      if (!r) {
        skip({ id: log.entityId!, nim: '', name: '', reason: 'LANGKAH_BERUBAH', message: WISUDA_DIHAPUS })
        continue
      }
      // Sudah diwisuda is final, except through Koreksi kehadiran: no Urungkan changes such a student's record, even one
      // whose step left no gelombang behind to compare (a waiting student's, before Koreksi made them Hadir)
      if (r.word === 'sudah_diwisuda') {
        skip(skipOf(r, 'SUDAH_DIWISUDA', SUDAH_DIWISUDA))
        continue
      }
      const after = log.after as Partial<State>
      const from = stateOf(r)
      const to: State = { ...from, ...(log.before as Partial<State>) }
      const same = Object.entries(after).every(([k, v]) => from[k as keyof State] === v)
      if (!same || (to.roundId && to.roundId !== from.roundId && to.roundId !== open?.id)) {
        skip(skipOf(r, 'LANGKAH_BERUBAH', BERUBAH))
        continue
      }
      // Back from Batal wisuda with no gelombang to go back to: they join as a fresh Lulus would, by the laporan day, so a
      // gelombang opened or moved later since (which passed them over) takes them in
      if (from.batalAt && !to.batalAt && !to.roundId) {
        const round = await joinableRound(tx, laporanDayOf(r.finalReceivedOn, r))
        if (round) Object.assign(to, { roundId: round.id, joinedAt: new Date().toISOString() })
      }
      await write(tx, r, from, to)
      const [before, restored] = changes(from, to)
      await recordAudit({ actorId: actor.id, action: 'graduation.urungkan', entityType: 'wisuda_record', entityId: r.id, before, after: { ...restored, undoes: String(auditId) }, ip: actor.ip }, tx)
      changed.add(r.id)
      // Read again: another of the ids may be an earlier step on the same student
      const [again] = await load(tx, [r.id])
      rows.set(r.id, again)
    }
    // A student whose newer step was undone and whose older step then was stale is changed, not skipped
    result.skipped = result.skipped.filter((k) => !changed.has(k.id))
    result.changedIds = [...changed]
    result.changed = changed.size
    return result
  })
}
