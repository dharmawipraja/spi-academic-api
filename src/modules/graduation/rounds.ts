import { desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { IsoInstant } from '../../lib/openapi.ts'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { pgError } from '../../lib/db-errors.ts'
import { AppError } from '../../lib/errors.ts'
import { formatTanggal, witaDate } from '../../lib/time.ts'
import type { Actor } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { kasirSyncedAt } from '../kasir/service.ts'
import { users } from '../auth/schema.ts'
import { latestMagang } from '../magang/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { graduationRounds, wisudaEntries, wisudaStatus } from './schema.ts'
import { WISUDA_WORDS, laporanDayOf } from './words.ts'
import type { WisudaWord } from './words.ts'
import { firstRow } from '../../lib/rows.ts'

// The ceremony and its place may wait until staff know them (left out or null)
export const RoundInput = z.object({
  name: z.string().trim().min(1).max(100),
  registrationClosesOn: z.iso.date(),
  paymentInstructions: z.string().trim().min(1).max(2000),
  ceremonyAt: z.iso.datetime({ offset: true }).nullable().optional(),
  location: z.string().trim().min(1).max(200).nullable().optional(),
}).strict().openapi('RoundInput')
export type RoundInput = z.infer<typeof RoundInput>

const Count = z.number().int()
// The phase decides the gelombang's sentence and main button (spec §6.3): Pendaftaran dibuka until Pendaftaran tutup
// (a WITA day) has passed, Pendaftaran ditutup until the ceremony's moment, then Upacara sudah lewat until closed
const RoundPhase = z.enum(['pendaftaran_dibuka', 'pendaftaran_ditutup', 'upacara_lewat', 'selesai']).openapi('RoundPhase')
// An open gelombang counts its students by word; a closed one what its entries ended as: Hadir as sudah_diwisuda, then
// tidak_hadir and tidak_ikut
const COUNT_KEYS = [...WISUDA_WORDS, 'tidak_hadir'] as const
type CountKey = (typeof COUNT_KEYS)[number]
export const RoundSummary = RoundInput.extend({
  id: z.string(),
  ceremonyAt: IsoInstant.nullable(),
  location: z.string().nullable(),
  closedAt: IsoInstant.nullable(),
  phase: RoundPhase,
  counts: z.object(Object.fromEntries(COUNT_KEYS.map((k) => [k, Count])) as Record<CountKey, typeof Count>),
  // When the payment figures were last read from kasir (null until the first sync since the API started)
  kasirSyncedAt: IsoInstant.nullable(),
}).openapi('RoundSummary')
export type RoundSummary = z.infer<typeof RoundSummary>

export const RoundList = z.object({ rounds: z.array(RoundSummary), waiting: Count }).openapi('RoundList')

type Round = typeof graduationRounds.$inferSelect

const notFound = () => new AppError(404, 'ROUND_NOT_FOUND', 'Gelombang wisuda tidak ditemukan. Muat ulang halaman Wisuda, lalu coba lagi.')
const stillOpen = (name: string) => new AppError(409, 'ROUND_STILL_OPEN', `${name} masih terbuka. Tutup ${name} dulu setelah upacaranya, lalu buka gelombang baru.`)
const closedRound = () => new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup: hanya nama, waktu dan tempat upacaranya yang masih bisa diubah')
// A closed gelombang's ceremony stays in the past: its attendance is recorded. An open one's may move to a day to come,
// a postponement noticed after the planned time (owner, 2026-12-09); nobody's attendance is recorded before closing
const ceremonyPassed = (r: Round) => new AppError(409, 'CEREMONY_PASSED',
  `${r.name} sudah ditutup (upacaranya ${formatTanggal(witaDate(r.ceremonyAt!))}), jadi tanggal upacaranya tidak dipindah ke hari yang akan datang. Bila tanggalnya salah, isi tanggal lain yang sudah lewat.`)
const nameTaken = (name: string) => new AppError(409, 'ROUND_NAME_TAKEN', `Nama ${name} sudah dipakai gelombang lain. Pakai nama yang berbeda, misalnya dengan tahun atau nomor urutnya.`)

// The ceremony's WITA day is on or after Pendaftaran tutup (spec §6.3)
function assertCeremonyAfterRegistration(r: { registrationClosesOn: string; ceremonyAt?: string | null }) {
  if (r.ceremonyAt && witaDate(new Date(r.ceremonyAt)) < r.registrationClosesOn) {
    throw new AppError(400, 'CEREMONY_BEFORE_REGISTRATION', `Tanggal upacara harus pada atau setelah Pendaftaran tutup (${formatTanggal(r.registrationClosesOn)}).`)
  }
}

// `name` is the name the request tried to use; the open gelombang is read after the failed transaction
const mapPgError = async (err: unknown, name?: string): Promise<unknown> => {
  const { code, constraint } = pgError(err)
  if (code !== '23505') return err
  if (constraint === 'graduation_rounds_one_open') return stillOpen((await currentRound())?.name ?? 'Gelombang yang terbuka')
  if (constraint === 'graduation_rounds_name_unique') return nameTaken(name ?? 'itu')
  return err
}

// Opening, closing and moving a round's Pendaftaran tutup, and placing a new Lulus student, all take this lock, so a
// Lulus can't slip past a round being opened (and wait for the whole round) or land in one being closed
export const lockRounds = (tx: DbOrTx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('graduation_rounds'))`)

// The day a Lulus joins a gelombang by: its final document's (latest_magang), or its laporan's for a D3 made Lulus before
// the tugas akhir rule, which has none, so one old row never blocks the gelombang for everyone (src/db/invariants.ts names it)
export const joinDaySql = sql<string | null>`coalesce(${latestMagang.finalReceivedOn}, ${latestMagang.laporanReceivedOn})`

export const currentRound = async (tx: DbOrTx = db): Promise<Round | undefined> =>
  (await tx.select().from(graduationRounds).where(isNull(graduationRounds.closedAt)))[0]

// Students waiting for the next gelombang whose final document (the laporan, D3's tugas akhir) came in on or before `laporanBy` (its Pendaftaran tutup) join it
// at `now` (a JavaScript moment, like every wisuda moment): the one rule a Lulus joins by (joinableRound). Nobody leaves.
// Returns how many joined.
// The NIMs taken in, for the audit row (names repeat)
async function takeWaiting(tx: DbOrTx, roundId: string, now: Date, laporanBy: string): Promise<string[]> {
  const everyone = await tx.select({ id: wisudaStatus.studentProfileId, laporanOn: joinDaySql, nim: students.nim, name: users.name }).from(wisudaStatus)
    .innerJoin(studentProfiles, eq(studentProfiles.id, wisudaStatus.studentProfileId))
    .innerJoin(students, eq(students.id, studentProfiles.studentId))
    .innerJoin(users, eq(users.id, students.userId))
    .leftJoin(latestMagang, eq(latestMagang.studentProfileId, wisudaStatus.studentProfileId))
    .where(eq(wisudaStatus.word, 'menunggu'))
  // A waiting student is Lulus, so has a laporan; one without is stopped, not skipped over
  const waiting = everyone.filter((w) => laporanDayOf(w.laporanOn, w) <= laporanBy)
  if (waiting.length) await tx.insert(wisudaEntries).values(waiting.map((w) => ({ roundId, studentProfileId: w.id, joinedAt: now })))
  return waiting.map((w) => w.nim).sort()
}

const phaseOf = (r: Round, now: Date): RoundSummary['phase'] => {
  if (r.closedAt) return 'selesai'
  if (r.ceremonyAt && r.ceremonyAt.getTime() <= now.getTime()) return 'upacara_lewat'
  return witaDate(now) > r.registrationClosesOn ? 'pendaftaran_ditutup' : 'pendaftaran_dibuka'
}

async function summaries(where: SQL | undefined, now: Date, tx: DbOrTx): Promise<RoundSummary[]> {
  const rounds = await tx.select().from(graduationRounds).where(where).orderBy(sql`${graduationRounds.closedAt} is null desc`, desc(graduationRounds.registrationClosesOn))
  if (!rounds.length) return []
  const live = await tx
    .select({ roundId: wisudaStatus.roundId, word: wisudaStatus.word, n: sql<number>`count(*)`.mapWith(Number) })
    .from(wisudaStatus).where(isNotNull(wisudaStatus.roundId)).groupBy(wisudaStatus.roundId, wisudaStatus.word)
  const ended = await tx
    .select({ roundId: wisudaEntries.roundId, outcome: wisudaEntries.outcome, n: sql<number>`count(*)`.mapWith(Number) })
    .from(wisudaEntries).where(isNotNull(wisudaEntries.outcome)).groupBy(wisudaEntries.roundId, wisudaEntries.outcome)
  const syncedAt = kasirSyncedAt()?.toISOString() ?? null
  return rounds.map((r) => {
    const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Record<CountKey, number>
    if (r.closedAt) {
      for (const e of ended) if (e.roundId === r.id) counts[e.outcome === 'hadir' ? 'sudah_diwisuda' : e.outcome!] = e.n
    } else {
      for (const c of live) if (c.roundId === r.id) counts[c.word as WisudaWord] = c.n
    }
    return {
      id: r.id,
      name: r.name,
      registrationClosesOn: r.registrationClosesOn,
      paymentInstructions: r.paymentInstructions,
      ceremonyAt: r.ceremonyAt?.toISOString() ?? null,
      location: r.location,
      closedAt: r.closedAt?.toISOString() ?? null,
      phase: phaseOf(r, now),
      counts,
      kasirSyncedAt: syncedAt,
    }
  })
}

const summaryOf = async (id: string, tx: DbOrTx = db, now = new Date()) => (await summaries(eq(graduationRounds.id, id), now, tx))[0]

/** Open round first, then the rest newest first, plus how many students wait for the next round */
export async function listRounds(now = new Date()): Promise<z.infer<typeof RoundList>> {
  const [rounds, counted] = await Promise.all([
    summaries(undefined, now, db),
    db.select({ waiting: sql<number>`count(*)`.mapWith(Number) }).from(wisudaStatus).where(eq(wisudaStatus.word, 'menunggu')),
  ])
  const { waiting } = firstRow(counted)
  return { rounds, waiting }
}

/**
 * Opens a round, only when every other round is closed, and brings in the waiting students whose laporan came in by its
 * Pendaftaran tutup: with a day still to come that is everyone waiting (G-17).
 */
export async function createRound(input: RoundInput, actor: Actor): Promise<RoundSummary> {
  assertCeremonyAfterRegistration(input)
  try {
    return await db.transaction(async (tx) => (await summaryOf((await createRoundIn(tx, input, actor)).id, tx))!)
  } catch (err) {
    throw await mapPgError(err, input.name)
  }
}

/**
 * Buka gelombang inside the caller's transaction: the lock, the round, the waiting students it takes in and the audit row.
 * Returns the round's id and the NIMs taken in.
 */
export async function createRoundIn(tx: DbOrTx, input: RoundInput, actor: Actor): Promise<{ id: string; joined: string[] }> {
  await lockRounds(tx)
  const open = await currentRound(tx)
  if (open) throw stillOpen(open.name)
  const round = firstRow(await tx
    .insert(graduationRounds)
    .values({ ...input, ceremonyAt: input.ceremonyAt ? new Date(input.ceremonyAt) : null, location: input.location ?? null })
    .returning({ id: graduationRounds.id }))
  const joined = await takeWaiting(tx, round.id, new Date(), input.registrationClosesOn)
  await recordAudit({ actorId: actor.id, action: 'graduation.round_created', entityType: 'graduation_round', entityId: round.id, after: { ...input, joined: joined.length, ...(joined.length && { joinedNims: joined }) }, ip: actor.ip }, tx)
  return { id: round.id, joined }
}

// How many waiting students a later Pendaftaran tutup took in, so staff are told who changed round
export const RoundUpdated = RoundSummary.extend({ joined: z.number().int() }).openapi('RoundUpdated')
export type RoundUpdated = z.infer<typeof RoundUpdated>

export async function updateRound(id: string, patch: Partial<RoundInput>, actor: Actor, now = new Date()): Promise<RoundUpdated> {
  try {
    return await db.transaction(async (tx) => {
      const { joined } = await updateRoundIn(tx, id, patch, actor, now)
      return { ...(await summaryOf(id, tx, now))!, joined }
    })
  } catch (err) {
    throw await mapPgError(err, patch.name)
  }
}

/** Ubah gelombang inside the caller's transaction: a later Pendaftaran tutup takes in the waiting students it reaches, counted in `joined` */
export async function updateRoundIn(tx: DbOrTx, id: string, patch: Partial<RoundInput>, actor: Actor, now = new Date()): Promise<{ joined: number }> {
  await lockRounds(tx)
  const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
  if (!round) throw notFound()
  const current = { name: round.name, registrationClosesOn: round.registrationClosesOn, paymentInstructions: round.paymentInstructions, ceremonyAt: round.ceremonyAt?.toISOString() ?? null, location: round.location }
  // The ceremony time compares as a moment, so the same time written with another offset isn't an edit
  const same = (k: keyof RoundInput) =>
    k === 'ceremonyAt' ? (patch.ceremonyAt ? new Date(patch.ceremonyAt).getTime() : null) === (current.ceremonyAt ? new Date(current.ceremonyAt).getTime() : null) : patch[k] === current[k]
  const keys = (Object.keys(patch) as (keyof RoundInput)[]).filter((k) => patch[k] !== undefined && !same(k))
  // A closed round keeps its students and its Pendaftaran tutup; its name and the ceremony's time and place can still be corrected
  if (round.closedAt && keys.some((k) => k === 'registrationClosesOn' || k === 'paymentInstructions')) throw closedRound()
  let joined = 0
  if (keys.length) {
    const next = { ...current, ...patch }
    if (keys.includes('ceremonyAt') && round.closedAt && round.ceremonyAt && round.ceremonyAt.getTime() <= now.getTime() && (!next.ceremonyAt || new Date(next.ceremonyAt).getTime() > now.getTime())) throw ceremonyPassed(round)
    // Checked on the pair as it will be, so one request can move both
    assertCeremonyAfterRegistration(next)
    await tx
      .update(graduationRounds)
      .set({ ...Object.fromEntries(keys.map((k) => [k, next[k]])), ...(keys.includes('ceremonyAt') ? { ceremonyAt: next.ceremonyAt ? new Date(next.ceremonyAt) : null } : {}), updatedAt: new Date() })
      .where(eq(graduationRounds.id, id))
    // While a round is open, everyone waiting has a laporan after its old Pendaftaran tutup. The new day takes in those
    // whose laporan came in by it, as if they had been on time (spec §6.3), even when that day has passed.
    const joinedNims = keys.includes('registrationClosesOn') ? await takeWaiting(tx, id, new Date(), next.registrationClosesOn) : []
    joined = joinedNims.length
    const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
    const after = { ...Object.fromEntries(keys.map((k) => [k, next[k]])), ...(keys.includes('registrationClosesOn') ? { joined, ...(joined && { joinedNims }) } : {}) }
    await recordAudit({ actorId: actor.id, action: 'graduation.round_updated', entityType: 'graduation_round', entityId: id, before, after, ip: actor.ip }, tx)
  }
  return { joined }
}

export const RoundDeleted = z.object({ returned: z.number().int(), tidakIkutDropped: z.number().int() }).openapi('RoundDeleted')

/**
 * Hapus gelombang (spec §6.3, G-16), only while it is open and before its ceremony: everyone in it goes back to waiting.
 * Fee ticks live on the wisuda record, so none is lost; the Tidak ikut reasons recorded in it are dropped (their own audit
 * rows keep them). The answer counts both, as the confirm did.
 */
export async function deleteRound(id: string, actor: Actor, now = new Date()): Promise<z.infer<typeof RoundDeleted>> {
  return db.transaction(async (tx) => {
    await lockRounds(tx)
    const [round] = await tx.select().from(graduationRounds).where(eq(graduationRounds.id, id)).for('update')
    if (!round) throw notFound()
    if (round.closedAt) throw new AppError(409, 'ROUND_CLOSED', 'Gelombang ini sudah ditutup, jadi tidak bisa dihapus. Hasilnya diubah satu per satu lewat Koreksi kehadiran.')
    if (round.ceremonyAt && round.ceremonyAt.getTime() <= now.getTime()) {
      throw new AppError(409, 'ROUND_CEREMONY_PASSED', `Upacara ${round.name} sudah lewat (${formatTanggal(witaDate(round.ceremonyAt))}), jadi gelombangnya tidak bisa dihapus. Catat kehadiran dan tutup gelombangnya.`)
    }
    const entries = await tx.delete(wisudaEntries).where(eq(wisudaEntries.roundId, id)).returning({ profileId: wisudaEntries.studentProfileId, tidakIkutReason: wisudaEntries.tidakIkutReason })
    await tx.delete(graduationRounds).where(eq(graduationRounds.id, id))
    const result = { returned: entries.length, tidakIkutDropped: entries.filter((e) => e.tidakIkutReason !== null).length }
    // Who was in it, so the audit log still says after the rows are gone (audit 2026-12-09)
    const returnedNims = entries.length ? (await tx.select({ nim: students.nim }).from(studentProfiles).innerJoin(students, eq(students.id, studentProfiles.studentId))
      .where(inArray(studentProfiles.id, entries.map((e) => e.profileId)))).map((r) => r.nim).sort() : []
    await recordAudit({ actorId: actor.id, action: 'graduation.round_deleted', entityType: 'graduation_round', entityId: id, before: { name: round.name, registrationClosesOn: round.registrationClosesOn, ...result, ...(returnedNims.length && { returnedNims }) }, ip: actor.ip }, tx)
    return result
  })
}
