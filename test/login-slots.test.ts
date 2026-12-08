import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, createUser } from './helpers.ts'

// Counts the password checks running at once
const running = vi.hoisted(() => ({ now: 0, most: 0 }))
vi.mock('../src/lib/passwords.ts', async (original) => {
  const real = await original<typeof import('../src/lib/passwords.ts')>()
  return {
    ...real,
    verifyPassword: async (hashed: string, plain: string) => {
      running.most = Math.max(running.most, ++running.now)
      try {
        await new Promise((r) => setTimeout(r, 20))
        return await real.verifyPassword(hashed, plain)
      } finally {
        running.now--
      }
    },
  }
})

// Each check holds a database connection while argon2 runs, so login takes a slot (4 at once) for it (audit 2026-12-08)
test('logins check at most 4 passwords at once, and all of them finish', async () => {
  const app = createApp()
  const users = await Promise.all(Array.from({ length: 8 }, () => createUser({ roles: ['staf_akademik'] })))
  const res = await Promise.all(users.map((u) => call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })))
  expect(res.map((r) => r.status)).toEqual(Array(8).fill(200))
  expect(running.most).toBe(4)
})
