import { eq, inArray, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { env } from '../../env.ts'
import { AppError } from '../../lib/errors.ts'
import { getMailer } from '../../lib/gmail.ts'
import { logger } from '../../lib/logger.ts'
import { UNUSABLE_PASSWORD_HASH, newTemporaryPassword } from '../../lib/passwords.ts'
import { Skip, skipOf } from '../../lib/skip.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import type { Actor } from '../../types.ts'
import { recordAudits } from '../audit/service.ts'
import { leftSpi } from '../auth/identifier.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { userRoles, users } from '../auth/schema.ts'
import { studentPasswordEmail } from '../users/account-email.ts'
import { BulkTarget, targets } from './bulk.ts'
import { students } from './schema.ts'

// Gmail sends one at a time: 100 keeps a run within a couple of minutes (a kelas is about 30)
export const LOGIN_ACTIVATION_LIMIT = 100
const TEMPORARY_PASSWORD_MS = 7 * 24 * 60 * 60_000
const MAX_FAILED_IN_A_ROW = 3

export const LoginActivationBody = z.object({ target: BulkTarget, resend: z.boolean().default(false) }).openapi('LoginActivationBody')
export type LoginActivationBody = z.infer<typeof LoginActivationBody>
// sending: the accounts the apply would email; skipped: who it leaves out and why. A student's programs are one account.
export const LoginActivationPreview = z.object({
  sending: z.number().int(),
  skipped: z.array(Skip),
  limit: z.number().int(),
  tooMany: z.boolean(),
  mailConfigured: z.boolean(),
}).openapi('LoginActivationPreview')
export type LoginActivationPreview = z.infer<typeof LoginActivationPreview>
// sentIds and every skip's id: the first picked program entry of the account, so the screen can tick it
export const LoginActivationResult = z.object({ sent: z.number().int(), sentIds: z.array(z.string()), failed: z.array(Skip), skipped: z.array(Skip) }).openapi('LoginActivationResult')
export type LoginActivationResult = z.infer<typeof LoginActivationResult>

type Account = { id: string; userId: string; nim: string; name: string; email: string | null; hash: string; mustChange: boolean; setAt: Date; active: boolean; left: boolean; pegawai: boolean }

/** The picked students' accounts, one per person (their first picked program entry); locked for the apply */
async function accountsOf(tx: DbOrTx, target: BulkTarget, lock: boolean): Promise<Account[]> {
  const first = new Map<string, { id: string; nim: string; name: string }>()
  for (const r of await targets(target, tx, lock)) if (!first.has(r.userId)) first.set(r.userId, { id: r.id, nim: r.nim, name: r.name })
  if (!first.size) return []
  const q = tx
    .select({
      userId: users.id, email: users.email, hash: users.passwordHash, mustChange: users.mustChangePassword, setAt: users.passwordSetAt, active: users.isActive, left: leftSpi,
      pegawai: sql<boolean>`exists (select 1 from ${userRoles} where ${userRoles.userId} = ${users.id} and ${inArray(userRoles.role, [...EMPLOYEE_ROLES])})`,
    })
    // The join (one student row per account) keeps the column names qualified, which leftSpi's subquery needs
    .from(users).innerJoin(students, eq(students.userId, users.id)).where(inArray(users.id, [...first.keys()])).orderBy(users.id)
  // Locked and read again after any wait, so two runs at once never both send to one account
  const rows = lock ? await q.for('update', { of: users }) : await q
  return rows.map((r) => ({ ...first.get(r.userId)!, ...r }))
}

const SKIPS = {
  INACTIVE: 'Akunnya dinonaktifkan Admin Sistem, jadi tidak bisa masuk. Minta Admin Sistem mengaktifkannya dulu.',
  LEFT_SPI: 'Sudah keluar dari SPI, jadi tidak bisa masuk.',
  PEGAWAI: 'Akun ini juga akun pegawai. Kata sandinya diatur Admin Sistem di Pengguna.',
  NO_EMAIL: 'Belum ada email. Isi emailnya di halaman mahasiswa dulu.',
  ALREADY_ACTIVE: 'Akun loginnya sudah aktif: mahasiswa ini sudah membuat kata sandi sendiri. Bila lupa kata sandinya, pilih mahasiswa ini saja lalu centang Kirim ulang.',
  WAITING: 'Kata sandi sementara sudah dikirim dan belum dipakai. Centang Kirim ulang untuk mengirim kata sandi baru.',
  EXPIRED: 'Kata sandi sementara sudah lewat 7 hari. Centang Kirim ulang untuk mengirim yang baru.',
} as const

/**
 * Who gets an email (resent: their password is replaced and their sessions end) and who is skipped, in the order the
 * screen reads. A password the student chose is replaced only by Kirim ulang for that one student ticked alone, for one
 * who forgot it (SAK-71): a run over several, or over a filter, never touches one.
 */
function decide(accounts: Account[], resend: boolean, target: BulkTarget) {
  const forgot = resend && 'ids' in target && accounts.length === 1
  const send: (Account & { email: string; resent: boolean })[] = []
  const skipped: Skip[] = []
  for (const a of accounts) {
    const skip = (reason: keyof typeof SKIPS, as: string = reason) => skipped.push(skipOf(a, as, SKIPS[reason]))
    const waiting = a.hash !== UNUSABLE_PASSWORD_HASH && a.mustChange
    // The login refuses a switched-off account, so a password would only mislead
    if (!a.active) skip('INACTIVE')
    else if (a.left) skip('LEFT_SPI')
    else if (a.pegawai) skip('PEGAWAI')
    else if (!a.email) skip('NO_EMAIL')
    else if (a.hash !== UNUSABLE_PASSWORD_HASH && !a.mustChange && !forgot) skip('ALREADY_ACTIVE')
    else if (waiting && !resend) skip(Date.now() - a.setAt.getTime() > TEMPORARY_PASSWORD_MS ? 'EXPIRED' : 'WAITING', 'WAITING')
    else send.push({ ...a, email: a.email, resent: a.hash !== UNUSABLE_PASSWORD_HASH })
  }
  return { send, skipped }
}

export async function previewLoginActivation(body: LoginActivationBody): Promise<LoginActivationPreview> {
  const { send, skipped } = decide(await accountsOf(db, body.target, false), body.resend, body.target)
  return { sending: send.length, skipped, limit: LOGIN_ACTIVATION_LIMIT, tooMany: send.length > LOGIN_ACTIVATION_LIMIT, mailConfigured: getMailer() !== null }
}

/**
 * Aktifkan akun login: a new temporary password for each account picked, saved in one transaction, then emailed one by
 * one to the account's own address. A failed email leaves that account waiting (Kirim ulang reaches it); the rest stand.
 */
export async function applyLoginActivation(body: LoginActivationBody, actor: Actor): Promise<LoginActivationResult> {
  const mailer = getMailer()
  if (!mailer) throw new AppError(409, 'MAIL_NOT_CONFIGURED', 'Email SPI belum diatur, jadi akun login belum bisa diaktifkan. Hubungi Admin Sistem.')
  // getMailer only knows the settings exist: a revoked token is found here, before any password is replaced
  await mailer.ping().catch((err: unknown) => {
    logger.warn({ err }, 'gmail sign-in check failed before Aktifkan akun login')
    throw new AppError(503, 'MAIL_UNREACHABLE', 'Email SPI tidak bisa dihubungi sekarang, jadi tidak ada kata sandi yang diubah. Coba lagi nanti atau hubungi Admin Sistem.')
  })
  const tooMany = () => new AppError(400, 'TOO_MANY_ACCOUNTS', `Paling banyak ${LOGIN_ACTIVATION_LIMIT} mahasiswa sekali kirim. Pilih lebih sedikit, misalnya per kelas.`)
  // Decided first without locks: a pick over the limit is refused before anything is locked, and the passwords (a slow
  // hash each) are made now, so the students stay locked only for the saving
  const planned = decide(await accountsOf(db, body.target, false), body.resend, body.target).send
  if (planned.length > LOGIN_ACTIVATION_LIMIT) throw tooMany()
  const made = new Map<string, Awaited<ReturnType<typeof newTemporaryPassword>>>()
  for (const a of planned) made.set(a.userId, await newTemporaryPassword())
  const { set, skipped } = await db.transaction(async (tx) => {
    // Decided again on the locked rows: another run or an edit may have changed them meanwhile
    const { send, skipped } = decide(await accountsOf(tx, body.target, true), body.resend, body.target)
    if (send.length > LOGIN_ACTIVATION_LIMIT) throw tooMany()
    const set: { account: (typeof send)[number]; temporaryPassword: string; passwordHash: string }[] = []
    for (const account of send) {
      // One that became sendable meanwhile (rare) gets its password here
      const { temporaryPassword, passwordHash } = made.get(account.userId) ?? await newTemporaryPassword()
      await tx.update(users).set({ passwordHash, mustChangePassword: true, passwordSetAt: new Date(), updatedAt: new Date() }).where(eq(users.id, account.userId))
      // A new password ends the sessions of the old one, as a reset does (ARCHITECTURE 7)
      if (account.resent) await revokeUserSessions(account.userId, {}, tx)
      set.push({ account, temporaryPassword, passwordHash })
    }
    await recordAudits(send.map((a) => ({ actorId: actor.id, action: a.resent ? 'student.login_resent' as const : 'student.login_activated' as const, entityType: 'user', entityId: a.userId, after: { email: a.email }, ip: actor.ip })), tx)
    return { set, skipped }
  })
  const sentIds: string[] = []
  const failed: Skip[] = []
  let failedInARow = 0
  for (const { account: a, temporaryPassword, passwordHash } of set) {
    const notSent = skipOf(a, 'SEND_FAILED', 'Email tidak terkirim. Centang Kirim ulang dan coba lagi nanti.')
    // Gmail down mid-run: each try waits up to 15 s, so after three in a row the rest are not tried
    if (failedInARow >= MAX_FAILED_IN_A_ROW) {
      failed.push(notSent)
      continue
    }
    // Read again: a Kirim ulang or a reset since the commit means this password no longer works, and the email may have changed
    const [now] = await db.select({ hash: users.passwordHash, email: users.email }).from(users).where(eq(users.id, a.userId))
    if (now?.hash !== passwordHash || !now.email) {
      failed.push(skipOf(a, 'PASSWORD_CHANGED', 'Kata sandinya diubah lagi sebelum email ini terkirim, jadi email ini tidak dikirim.'))
      continue
    }
    try {
      await mailer.send({ to: now.email, ...studentPasswordEmail({ name: a.name, nim: a.nim || null, email: now.email, temporaryPassword, loginUrl: `${env.APP_ORIGIN}/login` }) })
      sentIds.push(a.id)
      failedInARow = 0
    } catch (err) {
      logger.warn({ userId: a.userId, err }, 'student temporary password email not sent')
      failed.push(notSent)
      failedInARow++
    }
  }
  return { sent: sentIds.length, sentIds, failed, skipped }
}
