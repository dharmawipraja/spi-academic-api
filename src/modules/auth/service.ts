import { and, count, eq, gte, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { createAttemptLimiter } from '../../lib/attempt-limiter.ts'
import { AppError } from '../../lib/errors.ts'
import { networkOf } from '../../lib/request.ts'
import { DUMMY_HASH, hashPassword, verifyPassword } from '../../lib/passwords.ts'
import { ROLES } from '../../types.ts'
import { auditLogs } from '../audit/schema.ts'
import { createSlots } from '../../lib/slots.ts'
import { recordAudit } from '../audit/service.ts'
import { createHash } from 'node:crypto'
import { findUserForLogin, normalizeEmail } from './identifier.ts'
import { users } from './schema.ts'
import { createSession, getSessionUser, revokeUserSessions } from './sessions.ts'
import { firstRow } from '../../lib/rows.ts'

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
const TEMPORARY_PASSWORD_MS = 7 * 24 * 60 * 60_000
const WINDOW_MS = 15 * 60_000
// Transaction only (not DbOrTx): the advisory lock below is released when the transaction ends
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Meta = { ip: string | null; userAgent: string | null }

// One attempt per key at a time, so parallel guesses can't all see a count below the limit.
// The try variant fails fast instead of holding pool connections while waiting.
// Login and change-password failures share one budget per account.
async function attemptBlocked(tx: Tx, key: { entityType: string; entityId: string }): Promise<'busy' | 'limited' | null> {
  const lock = firstRow(await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext(${`${key.entityType}:${key.entityId}`})) as locked`))
  if (!lock.locked) return 'busy'
  const { n } = firstRow(await tx
    .select({ n: count() })
    .from(auditLogs)
    .where(and(
      inArray(auditLogs.action, ['auth.login_failed', 'auth.password_change_failed']),
      eq(auditLogs.entityType, key.entityType),
      eq(auditLogs.entityId, key.entityId),
      gte(auditLogs.createdAt, new Date(Date.now() - WINDOW_MS)),
    )))
  return n >= MAX_FAILURES ? 'limited' : null
}

// Unknown identifiers are keyed by email if it is one, else by hash, so a pasted password never reaches audit_logs. A "NIM shape" rule would store a password pasted into the identifier field in plain text whenever it looked like a NIM; the hash already gives each identifier a stable key.
const loginKeyFor = (identifier: string) =>
  z.email().safeParse(identifier).success ? identifier : `sha256:${createHash('sha256').update(identifier).digest('hex')}`

const blocked = (reason: 'busy' | 'limited') =>
  reason === 'busy'
    ? new AppError(429, 'ATTEMPT_IN_PROGRESS', 'Percobaan sebelumnya masih diproses. Coba lagi sebentar.')
    : new AppError(429, 'TOO_MANY_ATTEMPTS', 'Terlalu banyak percobaan masuk. Coba lagi dalam 15 menit.')

// Also per address, so one address can't spray guesses across many accounts. Generous, because a whole
// campus Wi-Fi reaches us from one address, and first logins type random temporary passwords.
export const LOGIN_IP_LIMIT = 50
export const loginIpLimiter = createAttemptLimiter({ max: LOGIN_IP_LIMIT, windowMs: WINDOW_MS })

// The password is checked inside a transaction (the account's attempt lock), so each check holds a database connection
// while argon2 runs; a few at a time leaves the rest of the pool for everyone else. Login and Ganti kata sandi share them.
const passwordChecks = createSlots(4)

export async function login(input: { identifier: string; password: string }, meta: Meta) {
  const ip = meta.ip && networkOf(meta.ip)
  // Taken before the password check, so parallel guesses can't all slip under the limit
  if (ip && !loginIpLimiter.take(ip)) throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Terlalu banyak percobaan masuk dari jaringan ini. Coba lagi dalam 15 menit.')
  let wrongPassword = false
  try {
    return await passwordChecks(() => checkLogin(input, meta))
  } catch (err) {
    wrongPassword = err instanceof AppError && err.code === 'INVALID_CREDENTIALS'
    throw err
  } finally {
    // Only a wrong password counts against the address
    if (ip && !wrongPassword) loginIpLimiter.refund(ip)
  }
}

async function checkLogin(input: { identifier: string; password: string }, meta: Meta) {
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
    // Checked after the password, so only someone who knows it learns the account exists
    if (user.mustChangePassword && Date.now() - user.passwordSetAt.getTime() > TEMPORARY_PASSWORD_MS) return { kind: 'expired' as const }

    const session = await createSession(user.id, meta, tx)
    await recordAudit({ actorId: user.id, action: 'auth.login', entityType: 'user', entityId: user.id, ip: meta.ip }, tx)
    return { kind: 'ok' as const, session }
  })
  if (outcome.kind === 'blocked') throw blocked(outcome.block)
  if (outcome.kind === 'failed') throw new AppError(401, 'INVALID_CREDENTIALS', 'Email/NIM atau kata sandi salah')
  if (outcome.kind === 'expired') throw new AppError(401, 'TEMPORARY_PASSWORD_EXPIRED', 'Kata sandi sementara ini sudah lewat 7 hari. Minta yang baru ke SPI: Staf Akademik untuk mahasiswa, Admin Sistem untuk pegawai.')
  const session = outcome.session
  const found = await getSessionUser(session.token)
  // The account was switched off, or the student set to Keluar, while the password was being checked: the session that
  // was just made is useless, and the answer is the same as for any refused login
  if (!found) {
    await revokeUserSessions(user!.id)
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Email/NIM atau kata sandi salah')
  }
  return { user: found.user satisfies Me, token: session.token, expiresAt: session.expiresAt }
}

type PasswordChange = { userId: string; sessionId: string; currentPassword: string; newPassword: string }
export const changePassword = (input: PasswordChange, actor: { id: string; ip: string | null }): Promise<void> => passwordChecks(() => checkAndChange(input, actor))

async function checkAndChange(input: PasswordChange, actor: { id: string; ip: string | null }): Promise<void> {
  const key = { entityType: 'user', entityId: input.userId }
  const outcome = await db.transaction(async (tx) => {
    const block = await attemptBlocked(tx, key)
    if (block) return block
    const [user] = await tx.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, input.userId))
    if (!user || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
      await recordAudit({ actorId: input.userId, action: 'auth.password_change_failed', ...key, ip: actor.ip }, tx)
      return 'wrong' as const // thrown after commit so the row is kept
    }
    return { verified: user.passwordHash }
  })
  if (outcome === 'busy' || outcome === 'limited') throw blocked(outcome)
  if (outcome === 'wrong') throw new AppError(400, 'WRONG_PASSWORD', 'Kata sandi lama salah')
  if (input.newPassword === input.currentPassword) throw new AppError(400, 'SAME_PASSWORD', 'Kata sandi baru harus berbeda')
  const passwordHash = await hashPassword(input.newPassword)
  await db.transaction(async (tx) => {
    // Only over the hash just verified: an admin reset since then stays, and this change is refused
    const [changed] = await tx.update(users).set({ passwordHash, mustChangePassword: false, passwordSetAt: new Date(), updatedAt: new Date() })
      .where(and(eq(users.id, input.userId), eq(users.passwordHash, outcome.verified))).returning({ id: users.id })
    if (!changed) throw new AppError(409, 'PASSWORD_CHANGED', 'Kata sandi akun ini baru saja diubah atau direset. Masuk lagi dengan kata sandi terbaru.')
    await revokeUserSessions(input.userId, { exceptSessionId: input.sessionId }, tx)
    await recordAudit({ actorId: actor.id, action: 'auth.password_changed', entityType: 'user', entityId: input.userId, ip: actor.ip }, tx)
  })
}
