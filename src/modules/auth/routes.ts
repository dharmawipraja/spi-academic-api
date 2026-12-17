import { createRoute, z } from '@hono/zod-openapi'
import { deleteCookie } from 'hono/cookie'
import { ErrorSchema, createRouter } from '../../lib/errors.ts'
import { badOrigin, security } from '../../lib/openapi.ts'
import { setLogUser } from '../../lib/logger.ts'
import { clientIp } from '../../lib/request.ts'
import { requireSession } from './middleware.ts'
import { Me, changePassword, login } from './service.ts'
import { env } from '../../env.ts'
import { SESSION_COOKIE, revokeSession, setSessionCookie } from './sessions.ts'

const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })

const loginRoute = createRoute({
  method: 'post',
  path: '/login',
  tags: ['auth'],
  request: {
    body: {
      content: { 'application/json': { schema: z.object({ identifier: z.string().min(1).max(200), password: z.string().min(1).max(200) }) } },
      required: true,
    },
  },
  responses: {
    200: { content: { 'application/json': { schema: z.object({ user: Me }) } }, description: 'Berhasil masuk' },
    401: errors('Email/NIM atau kata sandi salah'),
    ...badOrigin,
    422: errors('Data tidak valid'),
    429: errors('Terlalu banyak percobaan'),
  },
})

const logoutRoute = createRoute({
  method: 'post',
  path: '/logout',
  tags: ['auth'],
  security,
  middleware: [requireSession] as const,
  responses: { 204: { description: 'Berhasil keluar' }, 401: errors('Belum masuk'), ...badOrigin },
})

const changePasswordRoute = createRoute({
  method: 'post',
  path: '/change-password',
  tags: ['auth'],
  security,
  middleware: [requireSession] as const,
  request: {
    body: {
      content: { 'application/json': { schema: z.object({ currentPassword: z.string().min(1).max(200), newPassword: z.string().min(8).max(200) }) } },
      required: true,
    },
  },
  responses: {
    204: { description: 'Kata sandi diganti' },
    400: errors('Kata sandi lama salah, atau kata sandi baru sama dengan yang lama'),
    401: errors('Belum masuk'),
    ...badOrigin,
    409: errors('Kata sandi baru saja diubah atau direset di tempat lain'),
    422: errors('Data tidak valid'),
    429: errors('Terlalu banyak percobaan'),
  },
})

const meRoute = createRoute({
  method: 'get',
  path: '/me',
  tags: ['auth'],
  security,
  middleware: [requireSession] as const,
  responses: { 200: { content: { 'application/json': { schema: Me } }, description: 'Pengguna saat ini' }, 401: errors('Belum masuk'), ...badOrigin },
})

export const authRoutes = createRouter()
  .openapi(loginRoute, async (c) => {
    const { identifier, password } = c.req.valid('json')
    const { user, token, expiresAt } = await login({ identifier, password }, { ip: clientIp(c), userAgent: c.req.header('user-agent') ?? null })
    setSessionCookie(c, token, expiresAt)
    setLogUser(user.id)
    return c.json({ user }, 200)
  })
  .openapi(logoutRoute, async (c) => {
    await revokeSession(c.get('sessionId'))
    // Secure as set: a __Host- cookie can't be cleared without it
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: env.COOKIE_SECURE })
    return c.body(null, 204)
  })
  .openapi(meRoute, (c) => c.json(c.get('user'), 200))
  .openapi(changePasswordRoute, async (c) => {
    const { currentPassword, newPassword } = c.req.valid('json')
    const user = c.get('user')
    await changePassword({ userId: user.id, sessionId: c.get('sessionId'), currentPassword, newPassword }, { id: user.id, ip: clientIp(c) })
    return c.body(null, 204)
  })
