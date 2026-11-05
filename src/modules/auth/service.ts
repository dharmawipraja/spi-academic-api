import { and, count, eq, gte, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { hashPassword, verifyPassword } from '../../lib/passwords.ts'
import { ROLES } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { recordAudit } from '../audit/service.ts'
import { createHash } from 'node:crypto'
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
// Transaction only (not DbOrTx): the advisory lock below is released when the transaction ends
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Meta = { ip: string | null; userAgent: string | null }

// One attempt per key at a time, so parallel guesses can't all see a count below the limit.
// The try variant fails fast instead of holding pool connections while waiting.
// Login and change-password failures share one budget per account.
async function attemptBlocked(tx: Tx, key: { entityType: string; entityId: string }): Promise<'busy' | 'limited' | null> {
  const [lock] = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext(${`${key.entityType}:${key.entityId}`})) as locked`)
  if (!lock.locked) return 'busy'
  const [{ n }] = await tx
    .select({ n: count() })
    .from(auditLogs)
    .where(and(
      inArray(auditLogs.action, ['auth.login_failed', 'auth.password_change_failed']),
      eq(auditLogs.entityType, key.entityType),
      eq(auditLogs.entityId, key.entityId),
      gte(auditLogs.createdAt, new Date(Date.now() - WINDOW_MS)),
    ))
  return n >= MAX_FAILURES ? 'limited' : null
}

// Unknown identifiers are keyed by email if it is one, else by hash, so a pasted password never reaches audit_logs. A "NIM shape" rule would store a password pasted into the identifier field in plain text whenever it looked like a NIM; the hash already gives each identifier a stable key.
const loginKeyFor = (identifier: string) =>
  z.email().safeParse(identifier).success ? identifier : `sha256:${createHash('sha256').update(identifier).digest('hex')}`

const blocked = (reason: 'busy' | 'limited') =>
  reason === 'busy'
    ? new AppError(429, 'ATTEMPT_IN_PROGRESS', 'Percobaan sebelumnya masih diproses. Coba lagi sebentar.')
    : new AppError(429, 'TOO_MANY_ATTEMPTS', 'Terlalu banyak percobaan masuk. Coba lagi dalam 15 menit.')

export async function login(input: { identifier: string; password: string }, meta: Meta) {
  const identifier = normalizeEmail(input.identifier)
  const user = await findUserForLogin(identifier)
  const key = user ? { entityType: 'user', entityId: user.id } : { entityType: 'login', entityId: loginKeyFor(identifier) }

  const outcome = await db.transaction(async (tx) => {
    const block = await attemptBlocked(tx, key)
    if (block) return { kind: 'blocked' as const, block }

    const ok = await verifyPassword(user ? user.passwordHash : DUMMY_HASH, input.password)
    if (!user || !ok || !user.isActive) {
      await recordAudit({ actorId: null, action: 'auth.login_failed', ...key, ip: meta.ip }, tx)
      return { kind: 'failed' as const } // thrown after commit so the row is kept
    }

    const session = await createSession(user.id, meta, tx)
    await recordAudit({ actorId: user.id, action: 'auth.login', entityType: 'user', entityId: user.id, ip: meta.ip }, tx)
    return { kind: 'ok' as const, session }
  })
  if (outcome.kind === 'blocked') throw blocked(outcome.block)
  if (outcome.kind === 'failed') throw new AppError(401, 'INVALID_CREDENTIALS', 'Email/NIM atau kata sandi salah')
  const session = outcome.session
  const found = await getSessionUser(session.token)
  return { user: found!.user satisfies Me, token: session.token, expiresAt: session.expiresAt }
}

export async function changePassword(
  input: { userId: string; sessionId: string; currentPassword: string; newPassword: string },
  actor: { id: string; ip: string | null },
): Promise<void> {
  const key = { entityType: 'user', entityId: input.userId }
  const outcome = await db.transaction(async (tx) => {
    const block = await attemptBlocked(tx, key)
    if (block) return block
    const [user] = await tx.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, input.userId))
    if (!user || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
      await recordAudit({ actorId: input.userId, action: 'auth.password_change_failed', ...key, ip: actor.ip }, tx)
      return 'wrong' as const // thrown after commit so the row is kept
    }
    return 'ok' as const
  })
  if (outcome === 'busy' || outcome === 'limited') throw blocked(outcome)
  if (outcome === 'wrong') throw new AppError(400, 'WRONG_PASSWORD', 'Kata sandi lama salah')
  if (input.newPassword === input.currentPassword) throw new AppError(400, 'SAME_PASSWORD', 'Kata sandi baru harus berbeda')
  const passwordHash = await hashPassword(input.newPassword)
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash, mustChangePassword: false, updatedAt: new Date() }).where(eq(users.id, input.userId))
    await revokeUserSessions(input.userId, { exceptSessionId: input.sessionId }, tx)
    await recordAudit({ actorId: actor.id, action: 'auth.password_changed', entityType: 'user', entityId: input.userId, ip: actor.ip }, tx)
  })
}
