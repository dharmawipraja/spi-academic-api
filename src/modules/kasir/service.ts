import { and, eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { getKasir, type KasirAccount } from '../../lib/kasir.ts'
import { logger } from '../../lib/logger.ts'
import { students } from '../students/schema.ts'

// A kasir account's two amounts; a lookup answer, whose total of 0 is already null, fits too
type Amounts = Pick<KasirAccount, 'paidAmount'> & { totalFee: number | null }

/** What a student's row holds for a kasir account: no account is belum diisi, and a kasir total of 0 is a total not set yet */
export const kasirFigures = (a: Amounts | null | undefined): { totalFee: number | null; paidAmount: number | null } =>
  a ? { totalFee: a.totalFee === 0 ? null : a.totalFee, paidAmount: a.paidAmount } : { totalFee: null, paidAmount: null }

/** Kasir takes a minus in either amount (typed by hand, no minimum); such an account is not used, or a minus total would read as lunas */
export const isUsableAccount = (a: Amounts): boolean => a.paidAmount >= 0 && (a.totalFee ?? 0) >= 0

// A NIM kasir lists twice could carry either figure, so it is left out of the map and reported apart
async function readKasir(): Promise<{ accounts: Map<string, KasirAccount>; ambiguous: Set<string> } | null> {
  const kasir = getKasir()
  if (!kasir) return null
  try {
    const accounts = new Map<string, KasirAccount>()
    const ambiguous = new Set<string>()
    for (const a of await kasir.all()) {
      const nim = a.nim.trim().toUpperCase()
      if (accounts.has(nim)) ambiguous.add(nim)
      accounts.set(nim, a)
    }
    for (const nim of ambiguous) accounts.delete(nim)
    if (ambiguous.size) logger.warn({ count: ambiguous.size }, 'kasir lists some NIMs twice, skipped')
    return { accounts, ambiguous }
  } catch (err) {
    logger.warn({ err }, 'kasir accounts unavailable')
    return null
  }
}

/** Kasir's accounts by NIM; null when kasir isn't set up or can't be reached. A NIM kasir lists twice is left out. */
export async function kasirAccounts(): Promise<Map<string, KasirAccount> | null> {
  return (await readKasir())?.accounts ?? null
}

// More students losing their figures in one run than this many, or this share of those with figures, is a broken answer (owner, 2026-12-09)
const MAX_BLANKED = 10
const MAX_BLANKED_SHARE = 0.05

let syncedAt: Date | null = null
let running: Promise<boolean> | undefined

/** End of the last successful sync run, kept in memory */
export const kasirSyncedAt = (): Date | null => syncedAt
/** The same, as the responses carry it: ISO 8601 UTC, null before the first successful run */
export const kasirSyncedAtIso = (): string | null => syncedAt?.toISOString() ?? null

/** Why the last run left a student's figures as they were: kasir lists the NIM twice, has a minus, or left many out at once */
type KasirSkip = 'ambiguous' | 'negative' | 'kept'
export const KASIR_SKIPS = ['ambiguous', 'negative', 'kept'] as const satisfies readonly KasirSkip[]
// By NIM, from the last successful run, in memory beside syncedAt: their card shows the last good copy, not that run's time (SAK-52)
let skipped = new Map<string, KasirSkip>()
// The last run kept many students' figures: the sync runs every 15 minutes, so that is a Sentry issue once, not every run
let keptLastRun = false
export const kasirSkipped = (nim: string): KasirSkip | null => skipped.get(nim) ?? null

async function run(): Promise<boolean> {
  const read = await readKasir()
  if (!read) return false
  const { accounts, ambiguous } = read
  let changed = 0
  let unusable = 0
  const skippedNow = new Map<string, KasirSkip>()
  const rows = await db.select({ id: students.id, nim: students.nim, totalFee: students.totalFee, paidAmount: students.paidAmount }).from(students).orderBy(students.nim)
  // A short answer (a cut-off query, one batch) would blank every student it leaves out, and they would read as not lunas.
  // Many at once is far more likely a broken kasir than many accounts closed, so those keep their last figures this run.
  const withFigures = rows.filter((s) => s.paidAmount !== null)
  const blanked = withFigures.filter((s) => !ambiguous.has(s.nim) && !accounts.has(s.nim)).length
  const keepMissing = blanked > Math.min(MAX_BLANKED, withFigures.length * MAX_BLANKED_SHARE)
  if (keepMissing) {
    const line = { blanked, withFigures: withFigures.length }
    const message = 'kasir left out many students who have figures; their figures are kept'
    if (keptLastRun) logger.warn(line, message)
    else logger.error(line, message)
  }
  keptLastRun = keepMissing
  for (const s of rows) {
    // Kasir can't say which of two accounts is right, so the last good figures stay
    if (ambiguous.has(s.nim)) {
      skippedNow.set(s.nim, 'ambiguous')
      continue
    }
    const account = accounts.get(s.nim)
    if (!account && keepMissing) {
      skippedNow.set(s.nim, 'kept')
      continue
    }
    // A minus in kasir is a typo or a withdrawal past what was paid: the last good figures stay until kasir is corrected
    if (account && !isUsableAccount(account)) {
      unusable++
      skippedNow.set(s.nim, 'negative')
      continue
    }
    const next = kasirFigures(account)
    if (next.totalFee === s.totalFee && next.paidAmount === s.paidAmount) continue
    try {
      // One statement per student and no transaction, so it never holds one row lock while waiting for another.
      // The NIM in the WHERE: a NIM edit since the read above already took the new NIM's figures, so the old ones must not land.
      await db.update(students).set({ ...next, balanceUpdatedAt: new Date() }).where(and(eq(students.id, s.id), eq(students.nim, s.nim)))
      changed++
    } catch (err) {
      logger.error({ err, studentId: s.id }, 'kasir sync could not update a student')
    }
  }
  if (unusable) logger.warn({ count: unusable }, 'kasir has a negative amount for some students, skipped')
  syncedAt = new Date()
  skipped = skippedNow
  logger.info({ changed }, 'kasir sync')
  return true
}

/** Copies kasir's figures onto the students. Never throws; calls that overlap share one run. */
export function syncKasir(): Promise<boolean> {
  running ??= run()
    .catch((err) => {
      logger.error({ err }, 'kasir sync failed')
      return false
    })
    .finally(() => {
      running = undefined
    })
  return running
}

export const KasirLookup = z.discriminatedUnion('status', [
  z.object({ status: z.literal('found'), nim: z.string(), name: z.string(), totalFee: z.number().int().nullable(), paidAmount: z.number().int() }),
  z.object({ status: z.literal('missing') }),
  z.object({ status: z.literal('ambiguous'), message: z.string() }),
  // In kasir with a minus amount: no figures to use, as the sync skips it (isUsableAccount, SAK-83)
  z.object({ status: z.literal('unusable'), nim: z.string(), name: z.string(), message: z.string() }),
  z.object({ status: z.literal('unavailable'), message: z.string() }),
]).openapi('KasirLookup')

export async function lookupKasir(nim: string): Promise<z.infer<typeof KasirLookup>> {
  const kasir = getKasir()
  if (!kasir) return { status: 'unavailable', message: 'Kasir belum diatur' }
  try {
    const a = await kasir.find(nim.trim().toUpperCase())
    if (!a) return { status: 'missing' }
    if (a === 'ambiguous') return { status: 'ambiguous', message: 'NIM ini tercatat lebih dari sekali di kasir, jadi angka pembayarannya belum bisa dipakai. Minta kasir merapikan datanya dulu.' }
    if (!isUsableAccount(a)) return { status: 'unusable', nim: a.nim, name: a.name, message: 'Kasir mencatat angka minus untuk NIM ini, jadi angka pembayarannya belum bisa dipakai. Minta kasir membetulkannya dulu.' }
    return { status: 'found', nim: a.nim, name: a.name, totalFee: kasirFigures(a).totalFee, paidAmount: a.paidAmount }
  } catch (err) {
    logger.warn({ err }, 'kasir lookup failed')
    return { status: 'unavailable', message: 'Kasir tidak bisa dihubungi' }
  }
}
