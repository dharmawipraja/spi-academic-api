import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { handleError } from '../src/lib/errors.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { requireAuth, requireRole } from '../src/modules/auth/middleware.ts'
import type { AppEnv } from '../src/types.ts'
import { call, createUser, loginAs } from './helpers.ts'

const app = createApp()
// a tiny app for middleware tests; it needs handleError so AppErrors become 401/403 bodies, not 500s
const guarded = new Hono<AppEnv>().onError(handleError).get('/x', ...requireAuth, requireRole('admin_sistem'), (c) => c.text('ok'))

test('requireRole lets the right role through and blocks others', async () => {
  const admin = await createUser({ roles: ['admin_sistem', 'dosen'] })
  const dosen = await createUser({ roles: ['dosen'] })
  expect((await guarded.request('/x', { headers: { cookie: await loginAs(app, admin) } })).status).toBe(200)
  const res = await guarded.request('/x', { headers: { cookie: await loginAs(app, dosen) } })
  expect(res.status).toBe(403)
})

test('a user who must change their password is held at the gate until they do', async () => {
  const u = await createUser({ roles: ['admin_sistem'], mustChangePassword: true })
  const cookie = await loginAs(app, u)
  expect((await (await call(app, 'GET', '/api/auth/me', { cookie })).json()).mustChangePassword).toBe(true)
  const blocked = await guarded.request('/x', { headers: { cookie } })
  expect(blocked.status).toBe(403)
  expect((await blocked.json()).error.code).toBe('PASSWORD_CHANGE_REQUIRED')
  expect((await call(app, 'POST', '/api/auth/change-password', { cookie, json: { currentPassword: u.password, newPassword: 'baru-sekali-8' } })).status).toBe(204)
  expect((await guarded.request('/x', { headers: { cookie } })).status).toBe(200)
})

test('change-password checks the old password and refuses the same one', async () => {
  const u = await createUser()
  const cookie = await loginAs(app, u)
  const wrong = await call(app, 'POST', '/api/auth/change-password', { cookie, json: { currentPassword: 'salah', newPassword: 'baru-sekali-8' } })
  expect((await wrong.json()).error.code).toBe('WRONG_PASSWORD')
  const same = await call(app, 'POST', '/api/auth/change-password', { cookie, json: { currentPassword: u.password, newPassword: u.password } })
  expect((await same.json()).error.code).toBe('SAME_PASSWORD')
  const short = await call(app, 'POST', '/api/auth/change-password', { cookie, json: { currentPassword: u.password, newPassword: 'pendek' } })
  expect(short.status).toBe(422)
})

test('changing the password signs out other sessions only', async () => {
  const u = await createUser()
  const a = await loginAs(app, u)
  const b = await loginAs(app, u)
  await call(app, 'POST', '/api/auth/change-password', { cookie: a, json: { currentPassword: u.password, newPassword: 'baru-sekali-8' } })
  expect((await call(app, 'GET', '/api/auth/me', { cookie: a })).status).toBe(200)
  expect((await call(app, 'GET', '/api/auth/me', { cookie: b })).status).toBe(401)
})

test('a write from a foreign origin is refused; no origin or our origin passes', async () => {
  const body = { identifier: 'x@spi.test', password: 'x' }
  const evil = await call(app, 'POST', '/api/auth/login', { json: body, origin: 'https://evil.test' })
  expect(evil.status).toBe(403)
  expect((await evil.json()).error.code).toBe('BAD_ORIGIN')
  expect((await call(app, 'POST', '/api/auth/login', { json: body, origin: null })).status).toBe(401)
  expect((await call(app, 'GET', '/api/health', { origin: 'https://evil.test' })).status).toBe(200)
  // A GET another site started (a link to a transkrip download) is refused; the app's own and a typed-in URL pass
  const site = (value: string) => app.request('/api/health', { headers: { 'Sec-Fetch-Site': value } })
  expect(await Promise.all(['cross-site', 'same-site', 'same-origin', 'none'].map(async (v) => (await site(v)).status))).toEqual([403, 403, 200, 200])
})

const change = (cookie: string, currentPassword: string) =>
  call(app, 'POST', '/api/auth/change-password', { cookie, json: { currentPassword, newPassword: 'baru-sekali-8' } })

test('after 5 wrong current passwords, even the right one gets 429', async () => {
  const u = await createUser()
  const cookie = await loginAs(app, u)
  for (let i = 0; i < 5; i++) expect((await change(cookie, 'salah')).status).toBe(400)
  const res = await change(cookie, u.password)
  expect(res.status).toBe(429)
  expect((await res.json()).error.code).toBe('TOO_MANY_ATTEMPTS')
})

test('failed logins and failed password changes share one budget', async () => {
  const u = await createUser()
  const cookie = await loginAs(app, u)
  for (let i = 0; i < 3; i++) expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: 'salah' } })).status).toBe(401)
  for (let i = 0; i < 2; i++) expect((await change(cookie, 'salah')).status).toBe(400)
  expect((await change(cookie, u.password)).status).toBe(429)
})

test('a successful change writes one clean audit row and swaps the password', async () => {
  const u = await createUser()
  const cookie = await loginAs(app, u)
  expect((await change(cookie, u.password)).status).toBe(204)
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.password_changed'))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ actorId: u.id, entityType: 'user', entityId: u.id, before: null, after: null })
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: 'baru-sekali-8' } })).status).toBe(200)
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })).status).toBe(401)
})
