import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { DrizzleQueryError } from 'drizzle-orm'
import * as Sentry from '@sentry/node'
import pino from 'pino'
import { expect, test, vi } from 'vitest'
import { createLogger, logFileTargets, safeError } from '../src/lib/logger.ts'
import { scrubEvent } from '../src/instrument.ts'
import { AppError, handleError } from '../src/lib/errors.ts'
import { createApp } from '../src/app.ts'
import type { AppEnv } from '../src/types.ts'

const logLines = vi.hoisted(() => [] as string[])

// handleError logs through the shared logger; swap it for one we can read
vi.mock('../src/lib/logger.ts', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/lib/logger.ts')>()
  const logger = orig.createLogger({ write: (s: string) => logLines.push(s) })
  logger.level = 'info' // Vitest sets LOG_LEVEL=silent
  return { ...orig, logger }
})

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

test('LOG_DIR gets a daily info file with everything and an error file with errors only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'logs-'))
  const transport = pino.transport({ targets: logFileTargets(dir) })
  const log = createLogger(transport)
  log.level = 'info'
  log.info('hello')
  log.error({ body: { password: 'rahasia' } }, 'bad')
  await new Promise((resolve) => {
    transport.on('close', resolve)
    transport.end()
  })

  const files = readdirSync(dir).sort()
  const day = new Date().toISOString().slice(0, 10)
  expect(files).toEqual([`error.${day}.1.log`, `info.${day}.1.log`])
  const read = (name: string) => readFileSync(join(dir, name), 'utf8')
  expect(read(`info.${day}.1.log`)).toMatch(/hello[\s\S]*bad/)
  expect(read(`error.${day}.1.log`)).not.toContain('hello')
  expect(read(`error.${day}.1.log`)).toContain('bad')
  expect(read(`error.${day}.1.log`)).not.toContain('rahasia') // redaction still applies to the files
})

test('scrubEvent strips request data, cookies, query and headers, extra and exception params', () => {
  const out = scrubEvent({
    extra: { query: 'x' },
    exception: { values: [{ type: 'Error', value: 'Failed query: insert\nparams: a@spi.test,hash-secret' }] },
    request: {
      data: '{"password":"x"}',
      cookies: { sid: 's' },
      query_string: 'search=budi',
      headers: { cookie: 'sid=s', 'user-agent': 'UA', 'x-forwarded-for': '1.2.3.4' },
    },
  })
  expect(out.request).toEqual({ headers: { 'user-agent': 'UA' } })
  expect(out.extra).toBeUndefined()
  expect(out.exception?.values?.[0]?.value).toBe('Failed query: insert')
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

test('a DrizzleQueryError never leaks query params to the log or Sentry', async () => {
  const cause = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
    code: '23505',
    detail: 'Key (email)=(a@spi.test) already exists.',
    constraint_name: 'users_email_key',
  })
  const app = new Hono<AppEnv>()
    .onError(handleError)
    .use(async (c, next) => {
      c.set('user', { id: 'u-1', name: 'x', email: null, roles: [], mustChangePassword: false })
      await next()
    })
    .get('/things/:id', () => {
      throw new DrizzleQueryError('insert into "users" ...', ['a@spi.test', 'hash-secret'], cause)
    })
  vi.mocked(Sentry.captureException).mockClear()
  logLines.length = 0

  const res = await app.request('/things/42')
  expect(res.status).toBe(500)
  expect(await res.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Terjadi kesalahan pada server' } })

  const logged = logLines.join('')
  expect(logged).toContain('23505')
  expect(logged).not.toMatch(/a@spi\.test|hash-secret/)

  const [reported, hint] = vi.mocked(Sentry.captureException).mock.calls[0]!
  expect(reported).toBeInstanceOf(Error)
  expect(JSON.stringify([(reported as Error).message, (reported as Error).stack, hint])).not.toMatch(/a@spi\.test|hash-secret/)
  expect(hint).toMatchObject({ user: { id: 'u-1' }, tags: { route: '/things/:id' } })
  expect((hint as { tags: object }).tags).toHaveProperty('requestId')
})

test('safeError hides input that Postgres quotes in data errors, and params when there is no cause', () => {
  const cause = Object.assign(new Error('invalid input syntax for type uuid: "a@spi.test"'), { code: '22P02' })
  const safe = safeError(new DrizzleQueryError('select ...', ['a@spi.test'], cause))
  expect(JSON.stringify(safe)).not.toContain('a@spi.test')
  expect(safe.message).toBe('invalid input syntax for type uuid: "?"')

  const unique = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), { code: '23505' })
  expect(safeError(unique).message).toContain('"users_email_key"') // only data errors are masked

  const bare = new DrizzleQueryError('select ...', ['hash-secret'], undefined as unknown as Error)
  expect(JSON.stringify(safeError(bare))).not.toContain('hash-secret')
})

test('API responses are not cacheable', async () => {
  const res = await createApp().request('/api/nope')
  expect(res.headers.get('cache-control')).toBe('no-store')
})

test('malformed requests get a 4xx with the standard body and never reach Sentry', async () => {
  const app = createApp()
  vi.mocked(Sentry.captureException).mockClear()
  const bad = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: '{bad',
  })
  expect(bad.status).toBe(400)
  expect(await bad.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Permintaan tidak valid' } })
  const wrongType = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'text/plain' },
    body: 'identifier=x',
  })
  expect([400, 415]).toContain(wrongType.status)
  expect((await wrongType.json()).error.message).toBe('Permintaan tidak valid')
  expect(Sentry.captureException).not.toHaveBeenCalled()
})

test('a NUL byte in a text value is a 422, not a 500, and never reaches Sentry', async () => {
  vi.mocked(Sentry.captureException).mockClear()
  logLines.length = 0
  const res = await createApp().request('/api/auth/login', {
    method: 'POST',
    headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'a\u0000b', password: 'rahasia-123' }),
  })
  expect(res.status).toBe(422)
  expect(await res.json()).toEqual({ error: { code: 'VALIDATION_ERROR', message: 'Data tidak valid' } })
  expect(Sentry.captureException).not.toHaveBeenCalled()
  expect(logLines.join('')).not.toContain('a\\u0000b')
})
