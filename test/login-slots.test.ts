import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, createUser, loginAs } from './helpers.ts'

// Counts the argon2 work (a check or a hash) running at once
const running = vi.hoisted(() => ({ now: 0, most: 0 }))
vi.mock('../src/lib/passwords.ts', async (original) => {
  const real = await original<typeof import('../src/lib/passwords.ts')>()
  const counted = async <T>(work: () => Promise<T>): Promise<T> => {
    running.most = Math.max(running.most, ++running.now)
    try {
      await new Promise((r) => setTimeout(r, 20))
      return await work()
    } finally {
      running.now--
    }
  }
  return {
    ...real,
    verifyPassword: (hashed: string, plain: string) => counted(() => real.verifyPassword(hashed, plain)),
    hashPassword: (plain: string) => counted(() => real.hashPassword(plain)),
  }
})

// Each check holds a database connection while argon2 runs, so login takes a slot (4 at once) for it (audit 2026-12-08)
test('logins check at most 4 passwords at once, and all of them finish', async () => {
  const app = createApp()
  const users = await Promise.all(Array.from({ length: 8 }, () => createUser({ roles: ['staf_akademik'] })))
  running.most = 0
  const res = await Promise.all(users.map((u) => call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })))
  expect(res.map((r) => r.status)).toEqual(Array(8).fill(200))
  expect(running.most).toBe(4)
})

test('Ganti kata sandi takes the same 4 slots, for its check and its new hash', async () => {
  const app = createApp()
  const users = await Promise.all(Array.from({ length: 8 }, () => createUser({ roles: ['staf_akademik'] })))
  const cookies = await Promise.all(users.map((u) => loginAs(app, u)))
  running.most = 0
  const res = await Promise.all(users.map((u, i) => call(app, 'POST', '/api/auth/change-password', { cookie: cookies[i]!, json: { currentPassword: u.password, newPassword: 'baru-sekali-8' } })))
  expect(res.map((r) => r.status)).toEqual(Array(8).fill(204))
  expect(running.most).toBe(4)
})
