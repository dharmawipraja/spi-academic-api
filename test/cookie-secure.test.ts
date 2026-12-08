import { expect, test, vi } from 'vitest'
import { call, createUser, loginAs } from './helpers.ts'

// Production runs with COOKIE_SECURE=true and the __Host-sid cookie, which the rest of the suite never uses: a __Host-
// cookie can't be cleared without Secure, so a logout that drops it answers 500 there and the cookie stays (audit 2026-12-09)
test('with COOKIE_SECURE=true, login sets __Host-sid and logout clears it', async () => {
  vi.stubEnv('COOKIE_SECURE', 'true')
  vi.resetModules()
  try {
    const { createApp } = await import('../src/app.ts')
    const app = createApp()
    const cookie = await loginAs(app, await createUser({ roles: ['staf_akademik'] }))
    expect(cookie).toMatch(/^__Host-sid=/)
    const out = await call(app, 'POST', '/api/auth/logout', { cookie })
    expect(out.status).toBe(204)
    expect(out.headers.get('set-cookie')).toMatch(/^__Host-sid=; Max-Age=0; .*Path=\/; .*Secure/)
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})
