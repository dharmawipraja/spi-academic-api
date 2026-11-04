import { Hono } from 'hono'
import * as Sentry from '@sentry/node'
import { expect, test, vi } from 'vitest'
import { createLogger } from '../src/lib/logger.ts'
import { scrubEvent } from '../src/instrument.ts'
import { AppError, handleError } from '../src/lib/errors.ts'
import type { AppEnv } from '../src/types.ts'

// ESM namespaces can't be spied on, so mock the module
vi.mock('@sentry/node', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sentry/node')>()),
  captureException: vi.fn(),
}))

test('the logger redacts secrets', () => {
  const lines: string[] = []
  const log = createLogger({ write: (s: string) => lines.push(s) })
  log.level = 'info' // Vitest sets LOG_LEVEL=silent, which would make this test pass vacuously
  log.info({ body: { password: 'rahasia', newPassword: 'baru', temporaryPassword: 'tmp' } }, 'x')
  const out = lines.join('')
  expect(out).toContain('[Redacted]')
  expect(out).not.toMatch(/rahasia|baru|tmp/)
})

test('scrubEvent strips request data, cookies, query and headers', () => {
  const out = scrubEvent({
    request: {
      data: '{"password":"x"}',
      cookies: { sid: 's' },
      query_string: 'search=budi',
      headers: { cookie: 'sid=s', 'user-agent': 'UA', 'x-forwarded-for': '1.2.3.4' },
    },
  })
  expect(out.request).toEqual({ headers: { 'user-agent': 'UA' } })
})

test('an unexpected error becomes a 500 with the standard body and is reported to Sentry; an AppError is not', async () => {
  const app = new Hono<AppEnv>()
    .onError(handleError)
    .get('/boom', () => {
      throw new Error('boom')
    })
    .get('/nope', () => {
      throw new AppError(404, 'NOT_FOUND', 'Tidak ditemukan')
    })
  const res = await app.request('/boom')
  expect(res.status).toBe(500)
  expect(await res.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada server' } })
  await app.request('/nope')
  expect(Sentry.captureException).toHaveBeenCalledOnce()
})
