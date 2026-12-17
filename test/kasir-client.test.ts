import * as Sentry from '@sentry/node'
import { afterEach, expect, test, vi } from 'vitest'
import { createKasir } from '../src/lib/kasir.ts'
import { defined } from '../src/lib/test-support.ts'

vi.mock('@sentry/node', async (importOriginal) => ({ ...(await importOriginal<typeof import('@sentry/node')>()), captureMessage: vi.fn() }))
// An error line becomes the Sentry issue (reportLine), but Vitest sets LOG_LEVEL=silent, which writes no line at all
vi.mock('../src/lib/logger.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/lib/logger.ts')>()
  const logger = orig.createLogger({ write: () => undefined })
  logger.level = 'info'
  return { ...orig, logger }
})

const cfg = { url: 'https://kasir.test/api/m_mhs.php', apiKey: 'k'.repeat(32) }
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const row = { nim: '26FBS1001', name: 'Ayu', totalFee: 5_000_000, paidAmount: 2_000_000 }
const recorder = (answer: () => Response | Promise<Response>) => {
  const calls: { url: string; init: RequestInit }[] = []
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! })
    return answer()
  }) as typeof fetch
  return { calls, f }
}
const DOWN = 'Kasir tidak bisa dihubungi'

afterEach(() => vi.mocked(Sentry.captureMessage).mockClear())

test('all() sends the key in X-Api-Key and no nim', async () => {
  const { calls, f } = recorder(() => json({ students: [row] }))
  expect(await createKasir(cfg, f).all()).toEqual([row])
  expect(defined(calls[0]).url).toBe(cfg.url)
  expect((defined(calls[0]).init.headers as Record<string, string>)['X-Api-Key']).toBe(cfg.apiKey)
  expect(defined(calls[0]).init.method).toBe('GET')
})

test('all() normalizes NIMs', async () => {
  const { f } = recorder(() => json({ students: [{ ...row, nim: ' 26fbs1001 ' }] }))
  expect(defined((await createKasir(cfg, f).all())[0]).nim).toBe('26FBS1001')
})

test('find() asks for one NIM and returns it or null', async () => {
  const one = recorder(() => json({ students: [row] }))
  expect(await createKasir(cfg, one.f).find(' 26fbs1001')).toEqual(row)
  expect(defined(one.calls[0]).url.endsWith('?nim=26FBS1001')).toBe(true)
  const slash = recorder(() => json({ students: [] }))
  expect(await createKasir(cfg, slash.f).find('2223.26/07')).toBeNull()
  expect(defined(slash.calls[0]).url.endsWith('?nim=2223.26%2F07')).toBe(true)
})

test('find() answers ambiguous for a NIM kasir lists twice', async () => {
  const { f } = recorder(() => json({ students: [row, { ...row, nim: ' 26fbs1001', totalFee: 9_000_000 }] }))
  expect(await createKasir(cfg, f).find('26FBS1001')).toBe('ambiguous')
})

test('an empty list from all() is a failure', async () => {
  await expect(createKasir(cfg, recorder(() => json({ students: [] })).f).all()).rejects.toThrow(DOWN)
})

test.each([
  ['a non-2xx answer', () => json({ error: 'server' }, 500)],
  ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
  ['malformed JSON', () => new Response('<html>', { status: 200 })],
  ['a fractional amount', () => json({ students: [{ ...row, paidAmount: 10.5 }] })],
])('%s is a failure', async (_n, answer) => {
  await expect(createKasir(cfg, recorder(answer).f).all()).rejects.toThrow(DOWN)
})

test('a negative amount passes through', async () => {
  const { f } = recorder(() => json({ students: [{ ...row, paidAmount: -1000 }] }))
  expect(defined((await createKasir(cfg, f).all())[0]).paidAmount).toBe(-1000)
})

test('a refused key reaches Sentry once while it lasts, a kasir fault never', async () => {
  const spy = vi.mocked(Sentry.captureMessage)
  let status = 401
  const kasir = createKasir(cfg, recorder(() => json({ error: 'x' }, status)).f)
  await expect(kasir.all()).rejects.toThrow(DOWN)
  expect(spy).toHaveBeenCalledTimes(1)
  expect(spy.mock.calls[0]?.[0]).toBe('Kasir refused the request: 401')
  // The sync asks again every 15 minutes: the same refusal is not a new issue each time
  await expect(kasir.all()).rejects.toThrow(DOWN)
  expect(spy).toHaveBeenCalledTimes(1)
  status = 500
  await expect(kasir.all()).rejects.toThrow(DOWN)
  expect(spy).toHaveBeenCalledTimes(1)
  // A refusal after something else is reported again
  status = 401
  await expect(kasir.all()).rejects.toThrow(DOWN)
  expect(spy).toHaveBeenCalledTimes(2)
})

test('redirects are refused', async () => {
  const { calls, f } = recorder(() => json({ students: [row] }))
  await createKasir(cfg, f).all()
  expect(defined(calls[0]).init.redirect).toBe('error')
})

test('a slow kasir times out', async () => {
  const f = ((_u: unknown, init?: RequestInit) =>
    new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason)))) as typeof fetch
  await expect(createKasir(cfg, f, { timeoutMs: 20 }).all()).rejects.toThrow(DOWN)
})
