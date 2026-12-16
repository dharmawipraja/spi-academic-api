import { expect, test } from 'vitest'
import { envSchema } from '../src/env.ts'

const URL_ = 'https://kasir.example.id/api_akademik.php'
const KEY = '0123456789abcdef'.repeat(4)
// What startup prints for each problem (src/env.ts), empty when it would start
const problems = (vars: Record<string, string>) => {
  const r = envSchema.safeParse({ DATABASE_URL: 'postgres://localhost/x', APP_ORIGIN: 'http://localhost:5173', ...vars })
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
}

test('the kasir key is 64 lowercase hex characters, the only key Kasir SPI accepts', () => {
  expect(problems({ KASIR_URL: URL_, KASIR_API_KEY: KEY })).toEqual([])
  for (const key of ['k'.repeat(32), KEY.toUpperCase(), KEY.slice(1), `${KEY}0`])
    expect(problems({ KASIR_URL: URL_, KASIR_API_KEY: key })).toEqual(['KASIR_API_KEY: must be 64 lowercase hex characters (openssl rand -hex 32)'])
})

test('KASIR_URL and KASIR_API_KEY are set together or not at all', () => {
  expect(problems({})).toEqual([])
  expect(problems({ KASIR_URL: '', KASIR_API_KEY: '' })).toEqual([])
  expect(problems({ KASIR_URL: URL_ })).toEqual(['KASIR_API_KEY: must be set with KASIR_URL (set both or neither)'])
  expect(problems({ KASIR_API_KEY: KEY })).toEqual(['KASIR_URL: must be set with KASIR_API_KEY (set both or neither)'])
})

test('an optional setting left empty (KEY= in .env) counts as unset', () => {
  const r = envSchema.parse({ DATABASE_URL: 'postgres://localhost/x', APP_ORIGIN: 'http://localhost:5173', LOG_DIR: '', LISTEN_HOST: '127.0.0.1' })
  expect(r.LOG_DIR).toBeUndefined()
  expect(r.LISTEN_HOST).toBe('127.0.0.1')
  expect(r.SENTRY_DSN).toBeUndefined()
})
