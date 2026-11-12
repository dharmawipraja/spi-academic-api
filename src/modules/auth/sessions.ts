import { createHash, randomBytes } from 'node:crypto'
import { and, eq, lte, ne } from 'drizzle-orm'
import { setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { env } from '../../env.ts'
import { ROLES } from '../../types.ts'
import { leftSpi } from './identifier.ts'
import type { SessionUser } from '../../types.ts'
import { sessions, userRoles, users } from './schema.ts'

export const SESSION_COOKIE = 'sid'
const DAY = 24 * 3600_000
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const newExpiry = () => new Date(Date.now() + env.SESSION_TTL_DAYS * DAY)

export async function createSession(
  userId: string,
  meta: { ip: string | null; userAgent: string | null },
  tx: DbOrTx = db,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = newExpiry()
  await tx.insert(sessions).values({ id: sha256(token), userId, expiresAt, ip: meta.ip, userAgent: meta.userAgent })
  return { token, expiresAt }
}

export async function getSessionUser(token: string) {
  const id = sha256(token)
  const [row] = await db
    .select({ expiresAt: sessions.expiresAt, user: users, left: leftSpi })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, id))
  if (!row || row.expiresAt.getTime() <= Date.now() || !row.user.isActive || row.left) return null

  const roleRows = await db.select({ role: userRoles.role }).from(userRoles).where(eq(userRoles.userId, row.user.id))
  const held = new Set(roleRows.map((r) => r.role))
  const user: SessionUser = {
    id: row.user.id,
    name: row.user.name,
    email: row.user.email,
    roles: ROLES.filter((r) => held.has(r)),
    mustChangePassword: row.user.mustChangePassword,
  }

  let expiresAt = row.expiresAt
  const renewed = expiresAt.getTime() - Date.now() < (env.SESSION_TTL_DAYS * DAY) / 2
  if (renewed) {
    expiresAt = newExpiry()
    await db.update(sessions).set({ expiresAt }).where(eq(sessions.id, id))
  }
  return { sessionId: id, user, expiresAt, renewed }
}

/** Expired sessions are useless, and each one keeps an IP address and browser string. Returns how many went. */
export async function deleteExpiredSessions(now = new Date()): Promise<number> {
  return (await db.delete(sessions).where(lte(sessions.expiresAt, now)).returning({ id: sessions.id })).length
}

export async function revokeSession(sessionId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId))
}

export async function revokeUserSessions(userId: string, opts: { exceptSessionId?: string } = {}, tx: DbOrTx = db): Promise<void> {
  const own = eq(sessions.userId, userId)
  await tx.delete(sessions).where(opts.exceptSessionId ? and(own, ne(sessions.id, opts.exceptSessionId)) : own)
}

export function setSessionCookie(c: Context, token: string, expiresAt: Date): void {
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: env.COOKIE_SECURE, sameSite: 'Lax', path: '/', expires: expiresAt })
}
