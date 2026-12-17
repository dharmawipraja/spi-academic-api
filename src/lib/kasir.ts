import { z } from 'zod'
import { env } from '../env.ts'
import { logger } from './logger.ts'

/**
 * Read-only client for Kasir SPI's m_mhs endpoint: each student's Total bayar and Sudah dibayar. Values come back
 * as kasir holds them (a withdrawal can leave paidAmount negative); what to do with them is the sync service's call.
 */
export type KasirAccount = { nim: string; name: string; totalFee: number; paidAmount: number }
export type Kasir = {
  all(): Promise<KasirAccount[]>
  // 'ambiguous': kasir lists the NIM more than once
  find(nim: string): Promise<KasirAccount | 'ambiguous' | null>
}

const normalizeNim = (nim: string) => nim.trim().toUpperCase()
const answer = z.object({ students: z.array(z.object({ nim: z.string(), name: z.string(), totalFee: z.number().int(), paidAmount: z.number().int() })) })

export function createKasir(config: { url: string; apiKey: string }, fetchImpl: typeof fetch = fetch, { timeoutMs = 5000 } = {}): Kasir {
  const fail = (): never => {
    throw new Error('Kasir tidak bisa dihubungi')
  }
  // Kasir refused the last call: the sync asks every 15 minutes, so a refusal is reported once, not 96 times a day
  let refusing = false
  // Each call is one log line (`external call`, with its step, status and time), never its URL, which holds the NIM looked up
  const get = async (nim?: string): Promise<KasirAccount[]> => {
    const url = new URL(config.url)
    if (nim !== undefined) url.searchParams.set('nim', nim)
    const step = nim === undefined ? 'all' : 'find'
    const start = performance.now()
    const ms = () => Math.round(performance.now() - start)
    // redirect: 'error' so the key never follows a redirect to another host
    const res = await fetchImpl(url, { method: 'GET', headers: { 'X-Api-Key': config.apiKey }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }).catch((err: unknown) => {
      logger.warn({ service: 'kasir', step, ms: ms(), err }, 'kasir unreachable')
      return fail()
    })
    logger.info({ service: 'kasir', step, status: res.status, ms: ms() }, 'external call')
    if (!res.ok) {
      // A wrong key or a moved file won't heal on its own: an error line, so a Sentry issue, the first time it happens
      const refused = res.status < 500 && res.status !== 429
      if (refused && !refusing) logger.error({ service: 'kasir', step, status: res.status }, `Kasir refused the request: ${res.status}`)
      else logger.warn({ service: 'kasir', step, status: res.status }, 'kasir request failed')
      refusing = refused
      return fail()
    }
    refusing = false
    const parsed = answer.safeParse(await res.json().catch(() => null))
    if (!parsed.success) {
      logger.warn({ service: 'kasir', step, status: res.status }, 'kasir answer not understood')
      return fail()
    }
    return parsed.data.students.map((s) => ({ ...s, nim: normalizeNim(s.nim) }))
  }

  return {
    async all() {
      const students = await get()
      // An empty list is far more likely a broken kasir than a campus with no students
      if (students.length === 0) {
        logger.warn('kasir returned no students')
        return fail()
      }
      return students
    },
    async find(nim) {
      const n = normalizeNim(nim)
      const found = (await get(n)).filter((s) => s.nim === n)
      // Two accounts for one NIM could carry either figure, so neither is used (the sync skips such a NIM the same way)
      if (found.length > 1) {
        logger.warn({ count: found.length }, 'kasir lists a NIM more than once')
        return 'ambiguous'
      }
      return found[0] ?? null
    },
  }
}

let shared: Kasir | undefined
/** The one kasir client for this process; null until both KASIR_URL and KASIR_API_KEY are set */
export function getKasir(): Kasir | null {
  if (!env.KASIR_URL || !env.KASIR_API_KEY) return null
  return (shared ??= createKasir({ url: env.KASIR_URL, apiKey: env.KASIR_API_KEY }))
}
