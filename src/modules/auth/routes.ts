import { createRoute, z } from '@hono/zod-openapi'
import { deleteCookie } from 'hono/cookie'
import { ErrorSchema, createRouter } from '../../lib/errors.ts'
import { clientIp } from '../../lib/request.ts'
import { requireSession } from './middleware.ts'
import { Me, login } from './service.ts'
import { SESSION_COOKIE, revokeSession, setSessionCookie } from './sessions.ts'

const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })
const security = [{ cookieAuth: [] }]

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
  responses: { 204: { description: 'Berhasil keluar' }, 401: errors('Belum masuk') },
})

const meRoute = createRoute({
  method: 'get',
  path: '/me',
  tags: ['auth'],
  security,
  middleware: [requireSession] as const,
  responses: { 200: { content: { 'application/json': { schema: Me } }, description: 'Pengguna saat ini' }, 401: errors('Belum masuk') },
})

export const authRoutes = createRouter()
  .openapi(loginRoute, async (c) => {
    const { identifier, password } = c.req.valid('json')
    const { user, token, expiresAt } = await login({ identifier, password }, { ip: clientIp(c), userAgent: c.req.header('user-agent') ?? null })
    setSessionCookie(c, token, expiresAt)
    return c.json({ user }, 200)
  })
  .openapi(logoutRoute, async (c) => {
    await revokeSession(c.get('sessionId'))
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.body(null, 204)
  })
  .openapi(meRoute, (c) => c.json(c.get('user'), 200))
