import { eq } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { getKasir, type KasirAccount } from '../../lib/kasir.ts'
import { logger } from '../../lib/logger.ts'
import { students } from '../students/schema.ts'

/** What a student's row holds for a kasir account: no account is belum diisi, and a kasir total of 0 is a total not set yet */
export const kasirFigures = (a: KasirAccount | null | undefined): { totalFee: number | null; paidAmount: number | null } =>
  a ? { totalFee: a.totalFee === 0 ? null : a.totalFee, paidAmount: a.paidAmount } : { totalFee: null, paidAmount: null }

/** Kasir's accounts by NIM; null when kasir isn't set up or can't be reached. A NIM kasir lists twice is dropped, since either figure could be the wrong one. */
export async function kasirAccounts(): Promise<Map<string, KasirAccount> | null> {
  const kasir = getKasir()
  if (!kasir) return null
  try {
    const map = new Map<string, KasirAccount>()
    const twice = new Set<string>()
    for (const a of await kasir.all()) {
      if (map.has(a.nim)) twice.add(a.nim)
      map.set(a.nim, a)
    }
    for (const nim of twice) map.delete(nim)
    if (twice.size) logger.warn({ count: twice.size }, 'kasir lists some NIMs twice, skipped')
    return map
  } catch (err) {
    logger.warn({ err }, 'kasir accounts unavailable')
    return null
  }
}

let syncedAt: Date | null = null
let running: Promise<boolean> | undefined

/** End of the last successful sync run, kept in memory */
export const kasirSyncedAt = (): Date | null => syncedAt

async function run(): Promise<boolean> {
  const accounts = await kasirAccounts()
  if (!accounts) return false
  let changed = 0
  for (const s of await db.select({ id: students.id, nim: students.nim, totalFee: students.totalFee, paidAmount: students.paidAmount }).from(students)) {
    const next = kasirFigures(accounts.get(s.nim))
    if (next.totalFee === s.totalFee && next.paidAmount === s.paidAmount) continue
    try {
      // One statement per student and no transaction, so it never holds a lock another request waits on
      await db.update(students).set({ ...next, balanceUpdatedAt: new Date(), balanceUpdatedById: null }).where(eq(students.id, s.id))
      changed++
    } catch (err) {
      logger.error({ err, studentId: s.id }, 'kasir sync could not update a student')
    }
  }
  syncedAt = new Date()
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
  z.object({ status: z.literal('unavailable'), message: z.string() }),
]).openapi('KasirLookup')

export async function lookupKasir(nim: string): Promise<z.infer<typeof KasirLookup>> {
  const kasir = getKasir()
  if (!kasir) return { status: 'unavailable', message: 'Kasir belum diatur' }
  try {
    const a = await kasir.find(nim.trim().toUpperCase())
    if (!a) return { status: 'missing' }
    return { status: 'found', nim: a.nim, name: a.name, totalFee: kasirFigures(a).totalFee, paidAmount: a.paidAmount }
  } catch (err) {
    logger.warn({ err }, 'kasir lookup failed')
    return { status: 'unavailable', message: 'Kasir tidak bisa dihubungi' }
  }
}
