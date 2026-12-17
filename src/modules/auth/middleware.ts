import { getCookie } from 'hono/cookie'
import type { MiddlewareHandler } from 'hono'
import { AppError } from '../../lib/errors.ts'
import { setLogUser } from '../../lib/logger.ts'
import type { AppEnv, Role } from '../../types.ts'
import { SESSION_COOKIE, getSessionUser, setSessionCookie } from './sessions.ts'

export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE)
  const found = token ? await getSessionUser(token) : null
  if (!token || !found) throw new AppError(401, 'UNAUTHENTICATED', 'Silakan masuk terlebih dahulu')
  c.set('user', found.user)
  setLogUser(found.user.id)
  c.set('sessionId', found.sessionId)
  if (found.renewed) setSessionCookie(c, token, found.expiresAt)
  await next()
}

const requirePasswordChanged: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.get('user').mustChangePassword) throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Anda harus mengganti kata sandi terlebih dahulu')
  await next()
}

// Every route except me, logout and change-password uses this
export const requireAuth = [requireSession, requirePasswordChanged] as const

export function requireRole(...roles: Role[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.get('user').roles.some((r) => roles.includes(r))) throw new AppError(403, 'FORBIDDEN', 'Anda tidak memiliki akses')
    await next()
  }
}

// Shorthand for a route's middleware: logged in, password changed, and one of these roles
export const allow = (...roles: Role[]) => [...requireAuth, requireRole(...roles)]
