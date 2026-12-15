import { eq, sql } from 'drizzle-orm'
import { expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { hashPassword, verifyPassword } from '../src/lib/passwords.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { sessions, users } from '../src/modules/auth/schema.ts'
import { call, createUser, loginAs } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'

// wrap verifyPassword so calls can be counted
vi.mock('../src/lib/passwords.ts', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/lib/passwords.ts')>()
  return { ...mod, verifyPassword: vi.fn(mod.verifyPassword) }
})

const app = createApp()

test('login with the right email and password sets a session cookie', async () => {
  const u = await createUser({ email: 'admin@spi.test', roles: ['admin_sistem'] })
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })
  expect(res.status).toBe(200)
  expect((await res.json()).user).toMatchObject({ email: 'admin@spi.test', roles: ['admin_sistem'], mustChangePassword: false })
  const cookie = res.headers.get('set-cookie')!
  expect(cookie).toMatch(/^sid=/); expect(cookie).toMatch(/HttpOnly/); expect(cookie).toMatch(/SameSite=Lax/); expect(cookie).toMatch(/Path=\//)
})

test('email with capitals and spaces still logs in', async () => {
  const u = await createUser({ email: 'admin@spi.test' })
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: '  Admin@SPI.test ', password: u.password } })
  expect(res.status).toBe(200)
})

test('wrong password, unknown email and inactive user all get the same 401', async () => {
  const u = await createUser({ email: 'a@spi.test' })
  const off = await createUser({ email: 'off@spi.test', isActive: false })
  for (const body of [{ identifier: u.email, password: 'salah' }, { identifier: 'nobody@spi.test', password: 'x' }, { identifier: off.email, password: off.password }]) {
    const res = await call(app, 'POST', '/api/auth/login', { json: body })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: { code: 'INVALID_CREDENTIALS', message: 'Email/NIM atau kata sandi salah' } })
  }
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.login_failed'))).toHaveLength(3)
})

test('the 6th attempt within 15 minutes is refused even with the right password', async () => {
  const u = await createUser()
  for (let i = 0; i < 5; i++) await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: 'salah' } })
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })
  expect(res.status).toBe(429)
  expect((await res.json()).error.code).toBe('TOO_MANY_ATTEMPTS')
})

test('a login while another attempt on the account is running says busy, not locked out', async () => {
  const u = await createUser()
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`user:${u.id}`}))`)
    const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })
    expect(res.status).toBe(429)
    expect((await res.json()).error.code).toBe('ATTEMPT_IN_PROGRESS')
  })
})

test('failed attempts older than 15 minutes do not count', async () => {
  const u = await createUser()
  const old = new Date(Date.now() - 16 * 60_000)
  await db.insert(auditLogs).values(Array.from({ length: 5 }, () => ({ action: 'auth.login_failed', entityType: 'user', entityId: u.id, createdAt: old })))
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })).status).toBe(200)
})

test('an unknown email still runs one password verification', async () => {
  vi.mocked(verifyPassword).mockClear()
  await call(app, 'POST', '/api/auth/login', { json: { identifier: 'nobody@spi.test', password: 'x' } })
  expect(verifyPassword).toHaveBeenCalledOnce()
})

test('me needs a session and returns the user', async () => {
  expect((await call(app, 'GET', '/api/auth/me')).status).toBe(401)
  const u = await createUser({ name: 'Sari', roles: ['staf_akademik'] })
  const res = await call(app, 'GET', '/api/auth/me', { cookie: await loginAs(app, u) })
  expect(await res.json()).toEqual({ id: u.id, name: 'Sari', email: u.email, roles: ['staf_akademik'], mustChangePassword: false })
})

test('logout ends the session', async () => {
  const cookie = await loginAs(app, await createUser())
  expect((await call(app, 'POST', '/api/auth/logout', { cookie })).status).toBe(204)
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(401)
})

test('an expired session is rejected and an ageing one is extended', async () => {
  const cookie = await loginAs(app, await createUser())
  await db.update(sessions).set({ expiresAt: new Date(Date.now() + 24 * 3600_000) })
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(200)
  const s = firstRow(await db.select().from(sessions))
  expect(s.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000)
  await db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) })
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(401)
})

test('a session in use ends 30 days after login (owner, 2026-12-08)', async () => {
  const cookie = await loginAs(app, await createUser())
  const DAY = 24 * 3600_000
  // Logged in 28 days ago and used since: renewed only up to day 30, not a full week on
  await db.update(sessions).set({ createdAt: new Date(Date.now() - 28 * DAY), expiresAt: new Date(Date.now() + DAY) })
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(200)
  const s = firstRow(await db.select().from(sessions))
  expect(Math.abs(s.expiresAt.getTime() - (s.createdAt.getTime() + 30 * DAY))).toBeLessThan(1000)
  // An older session, even one whose expiry was renewed before the cap, is over
  await db.update(sessions).set({ createdAt: new Date(Date.now() - 31 * DAY), expiresAt: new Date(Date.now() + 5 * DAY) })
  expect((await call(app, 'GET', '/api/auth/me', { cookie })).status).toBe(401)
})

test('a successful login is audited and a malformed body is a 422', async () => {
  const u = await createUser()
  await loginAs(app, u)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.login'))).toEqual([expect.objectContaining({ actorId: u.id })])
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: 'x' } })
  expect(res.status).toBe(422)
  expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
})

test('parallel wrong guesses cannot exceed the 5-per-account limit', async () => {
  const u = await createUser()
  const res = await Promise.all(Array.from({ length: 10 }, () => call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: 'salah' } })))
  const statuses = res.map((r) => r.status)
  expect(statuses.every((s) => s === 401 || s === 429)).toBe(true)
  expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(5)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.entityId, u.id))).toHaveLength(statuses.filter((s) => s === 401).length)
  expect((await db.select().from(auditLogs).where(eq(auditLogs.entityId, u.id))).length).toBeLessThanOrEqual(5)
})

test('a non-email identifier is stored hashed, never as typed', async () => {
  await call(app, 'POST', '/api/auth/login', { json: { identifier: 'rahasia-banget-123', password: 'x' } })
  const [row] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.login_failed'))
  expect(row!.entityId).toMatch(/^sha256:[0-9a-f]{64}$/)
  expect(row!.entityId).not.toContain('rahasia')
})

test('an unknown email is still recorded as the email', async () => {
  await call(app, 'POST', '/api/auth/login', { json: { identifier: 'Nobody@SPI.test', password: 'x' } })
  const [row] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.login_failed'))
  expect(row!.entityId).toBe('nobody@spi.test')
})

test('five failures with the same non-email identifier lock the sixth', async () => {
  for (let i = 0; i < 5; i++) await call(app, 'POST', '/api/auth/login', { json: { identifier: 'rahasia-banget-123', password: 'x' } })
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: 'rahasia-banget-123', password: 'x' } })).status).toBe(429)
})

test('an account switched off while its password is being checked gets the usual 401 and keeps no session', async () => {
  const u = await createUser()
  const real = vi.mocked(verifyPassword).getMockImplementation()!
  // Admin Sistem deactivates the account (or staff set the student to Keluar) after the login found it active
  vi.mocked(verifyPassword).mockImplementationOnce(async (hash, password) => {
    await db.update(users).set({ isActive: false }).where(eq(users.id, u.id))
    return real(hash, password)
  })
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })
  expect(res.status).toBe(401)
  expect((await res.json()).error.code).toBe('INVALID_CREDENTIALS')
  expect(res.headers.get('set-cookie')).toBeNull()
  expect(await db.select().from(sessions).where(eq(sessions.userId, u.id))).toEqual([])
})

test('a password change does not overwrite an admin reset made while the old password was being checked', async () => {
  const u = await createUser()
  const cookie = await loginAs(app, u)
  const resetHash = await hashPassword('sementara-123')
  const real = vi.mocked(verifyPassword).getMockImplementation()!
  vi.mocked(verifyPassword).mockImplementationOnce(async (hash, password) => {
    await db.update(users).set({ passwordHash: resetHash, mustChangePassword: true }).where(eq(users.id, u.id))
    return real(hash, password)
  })
  const res = await call(app, 'POST', '/api/auth/change-password', { cookie, json: { currentPassword: u.password, newPassword: 'baru-sekali-8' } })
  expect([res.status, (await res.json()).error.code]).toEqual([409, 'PASSWORD_CHANGED'])
  expect(await db.select({ passwordHash: users.passwordHash, mustChangePassword: users.mustChangePassword }).from(users).where(eq(users.id, u.id))).toEqual([{ passwordHash: resetHash, mustChangePassword: true }])
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.password_changed'))).toEqual([])
})

test('a temporary password stops working 7 days after it was set, until Admin Sistem resets it', async () => {
  const u = await createUser({ mustChangePassword: true })
  const login = () => call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: u.password } })
  const setDaysAgo = (days: number) => db.update(users).set({ passwordSetAt: new Date(Date.now() - days * 86_400_000) }).where(eq(users.id, u.id))
  await setDaysAgo(6.9)
  expect((await login()).status).toBe(200)
  await db.delete(sessions).where(eq(sessions.userId, u.id))
  await setDaysAgo(7.1)
  const res = await login()
  const { error } = await res.json()
  expect([res.status, error.code]).toEqual([401, 'TEMPORARY_PASSWORD_EXPIRED'])
  // A student's comes from Staf Akademik (Aktifkan akun login), a pegawai's from Admin Sistem
  expect(error.message).toBe('Kata sandi sementara ini sudah lewat 7 hari. Minta yang baru ke SPI: Staf Akademik untuk mahasiswa, Admin Sistem untuk pegawai.')
  expect(res.headers.get('set-cookie')).toBeNull()
  expect(await db.select().from(sessions).where(eq(sessions.userId, u.id))).toEqual([])
  // A wrong password still gets the usual answer, so the message tells nothing to whoever doesn't know the password
  expect((await (await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: 'salah' } })).json()).error.code).toBe('INVALID_CREDENTIALS')
  // A password the user chose has no such limit
  await db.update(users).set({ mustChangePassword: false }).where(eq(users.id, u.id))
  expect((await login()).status).toBe(200)
  // A reset starts a fresh 7 days
  await db.update(users).set({ mustChangePassword: true }).where(eq(users.id, u.id))
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const { temporaryPassword } = await (await call(app, 'POST', `/api/users/${u.id}/reset-password`, { cookie: admin })).json()
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: u.email, password: temporaryPassword } })).status).toBe(200)
})
