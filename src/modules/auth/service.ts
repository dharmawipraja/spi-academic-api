import { and, count, eq, gte, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { hashPassword, verifyPassword } from '../../lib/passwords.ts'
import { ROLES } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { recordAudit } from '../audit/service.ts'
import { findUserForLogin, normalizeEmail } from './identifier.ts'
import { users } from './schema.ts'
import { createSession, getSessionUser, revokeUserSessions } from './sessions.ts'

export const Me = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    roles: z.array(z.enum(ROLES)),
    mustChangePassword: z.boolean(),
  })
  .openapi('Me')
export type Me = z.infer<typeof Me>

const MAX_FAILURES = 5
const WINDOW_MS = 15 * 60_000
// Verified against when the identifier matches no user, so timing doesn't reveal which emails exist
const DUMMY_HASH = await hashPassword('dummy-password-for-timing')
type Meta = { ip: string | null; userAgent: string | null }

export async function login(input: { identifier: string; password: string }, meta: Meta) {
  const identifier = normalizeEmail(input.identifier)
  const user = await findUserForLogin(identifier)
  const key = user ? { entityType: 'user', entityId: user.id } : { entityType: 'login', entityId: identifier }

  const tooMany = () => new AppError(429, 'TOO_MANY_ATTEMPTS', 'Terlalu banyak percobaan masuk. Coba lagi dalam 15 menit.')

  // One attempt per key at a time, so parallel guesses can't all see a count below the limit.
  // The try variant fails fast instead of holding pool connections while waiting.
  const outcome = await db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext(${`${key.entityType}:${key.entityId}`})) as locked`)
    if (!lock.locked) return { kind: 'limited' as const }

    const [{ n }] = await tx
      .select({ n: count() })
      .from(auditLogs)
      .where(and(
        eq(auditLogs.action, 'auth.login_failed'),
        eq(auditLogs.entityType, key.entityType),
        eq(auditLogs.entityId, key.entityId),
        gte(auditLogs.createdAt, new Date(Date.now() - WINDOW_MS)),
      ))
    if (n >= MAX_FAILURES) return { kind: 'limited' as const }

    const ok = await verifyPassword(user ? user.passwordHash : DUMMY_HASH, input.password)
    if (!user || !ok || !user.isActive) {
      await recordAudit({ actorId: null, action: 'auth.login_failed', ...key, ip: meta.ip }, tx)
      return { kind: 'failed' as const } // thrown after commit so the row is kept
    }

    const session = await createSession(user.id, meta, tx)
    await recordAudit({ actorId: user.id, action: 'auth.login', entityType: 'user', entityId: user.id, ip: meta.ip }, tx)
    return { kind: 'ok' as const, session }
  })
  if (outcome.kind === 'limited') throw tooMany()
  if (outcome.kind === 'failed') throw new AppError(401, 'INVALID_CREDENTIALS', 'Email/NIM atau kata sandi salah')
  const session = outcome.session
  const found = await getSessionUser(session.token)
  return { user: found!.user satisfies Me, token: session.token, expiresAt: session.expiresAt }
}

export async function changePassword(
  input: { userId: string; sessionId: string; currentPassword: string; newPassword: string },
  actor: { id: string; ip: string | null },
): Promise<void> {
  const [user] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, input.userId))
  if (!user || !(await verifyPassword(user.passwordHash, input.currentPassword))) throw new AppError(400, 'WRONG_PASSWORD', 'Kata sandi lama salah')
  if (input.newPassword === input.currentPassword) throw new AppError(400, 'SAME_PASSWORD', 'Kata sandi baru harus berbeda')
  const passwordHash = await hashPassword(input.newPassword)
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash, mustChangePassword: false }).where(eq(users.id, input.userId))
    await revokeUserSessions(input.userId, { exceptSessionId: input.sessionId }, tx)
    await recordAudit({ actorId: actor.id, action: 'auth.password_changed', entityType: 'user', entityId: input.userId, ip: actor.ip }, tx)
  })
}
