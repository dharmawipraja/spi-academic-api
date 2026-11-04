import { getCookie } from 'hono/cookie'
import type { MiddlewareHandler } from 'hono'
import { AppError } from '../../lib/errors.ts'
import type { AppEnv } from '../../types.ts'
import { SESSION_COOKIE, getSessionUser, setSessionCookie } from './sessions.ts'

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE)
  const found = token ? await getSessionUser(token) : null
  if (!token || !found) throw new AppError(401, 'UNAUTHENTICATED', 'Silakan masuk terlebih dahulu')
  c.set('user', found.user)
  c.set('sessionId', found.sessionId)
  if (found.renewed) setSessionCookie(c, token, found.expiresAt)
  await next()
}
