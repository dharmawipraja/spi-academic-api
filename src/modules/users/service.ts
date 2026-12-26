import { and, asc, count, eq, exists, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { IsoInstant } from '../../lib/openapi.ts'
import { sortedFirst } from '../../lib/pagination.ts'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { getMailer } from '../../lib/gmail.ts'
import { pgError } from '../../db/errors.ts'
import { UNUSABLE_PASSWORD_HASH, newTemporaryPassword } from '../../lib/passwords.ts'
import { EMPLOYEE_ROLES, ROLES } from '../../types.ts'
import type { Actor, Role } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { userRoles, users } from '../auth/schema.ts'
import { revokeUserSessions } from '../auth/sessions.ts'
import { PASSWORD_RESET, emailTemporaryPassword, noticeOldAddress } from './account-email.ts'
import type { EmailStatus, OldAddressNotice } from './account-email.ts'
import { magang } from '../magang/schema.ts'
import { studentProfiles, students } from '../students/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { courses } from '../courses/schema.ts'
import { employeeCourses } from '../employees/schema.ts'
import { jurusan } from '../jurusan/schema.ts'
import { classMeetings, classOfferings, meetingLecturers, offeringLecturers } from '../offerings/schema.ts'
import { stillToCome } from '../offerings/meetings.ts'
import { terms } from '../terms/schema.ts'
import { firstRow } from '../../lib/rows.ts'

export const UserSummary = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    roles: z.array(z.enum(ROLES)),
    isActive: z.boolean(),
    mustChangePassword: z.boolean(),
    createdAt: IsoInstant,
  })
  .openapi('UserSummary')
export type UserSummary = z.infer<typeof UserSummary>

const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Email sudah digunakan')
const notFound = () => new AppError(404, 'USER_NOT_FOUND', 'Pengguna tidak ditemukan')

// Roles in ROLES order, without duplicates
// Takes what the database holds, which may include a role no longer in ROLES; that one is left out
const inRolesOrder = (held: Iterable<string>): Role[] => {
  const set = new Set(held)
  return ROLES.filter((r) => set.has(r))
}

// Two admins racing past the pre-check hit the unique index; surface it as the same 409
const mapUniqueViolation = (err: unknown): unknown => {
  const pg = pgError(err)
  return pg.code === '23505' && pg.constraint?.includes('email') ? emailTaken() : err
}

async function summaries(rows: (typeof users.$inferSelect)[], tx: DbOrTx = db): Promise<UserSummary[]> {
  if (!rows.length) return []
  const roleRows = await tx.select().from(userRoles).where(inArray(userRoles.userId, rows.map((r) => r.id)))
  return rows.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    roles: inRolesOrder(roleRows.filter((r) => r.userId === u.id).map((r) => r.role)),
    isActive: u.isActive,
    mustChangePassword: u.mustChangePassword,
    createdAt: u.createdAt.toISOString(),
  }))
}

async function emailInUse(tx: DbOrTx, email: string, exceptId?: string): Promise<boolean> {
  const [row] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email))
  return !!row && row.id !== exceptId
}

// Creates the account, its roles and the audit row inside the caller's transaction; returns the new user ID
export async function insertAccount(
  tx: DbOrTx,
  input: { name: string; email: string | null; phone?: string | null; roles: Role[]; passwordHash: string },
  actor: Actor,
): Promise<string> {
  if (input.email && (await emailInUse(tx, input.email))) throw emailTaken()
  const row = firstRow(await tx
    .insert(users)
    .values({ name: input.name, email: input.email, phone: input.phone ?? null, passwordHash: input.passwordHash, mustChangePassword: true })
    .returning({ id: users.id }))
  if (input.roles.length) await tx.insert(userRoles).values(input.roles.map((role) => ({ userId: row.id, role })))
  await recordAudit({ actorId: actor.id, action: 'user.created', entityType: 'user', entityId: row.id, after: { email: input.email, roles: input.roles }, ip: actor.ip }, tx)
  return row.id
}

export async function createUserAccount(
  input: { name: string; email: string; roles: Role[] },
  actor: Actor,
): Promise<{ user: UserSummary; temporaryPassword: string }> {
  const email = normalizeEmail(input.email)
  const roles = inRolesOrder(input.roles)
  const { temporaryPassword, passwordHash } = await newTemporaryPassword()
  try {
    const user = await db.transaction(async (tx) => {
      const id = await insertAccount(tx, { name: input.name, email, roles, passwordHash }, actor)
      const row = firstRow(await tx.select().from(users).where(eq(users.id, id)))
      return firstRow(await summaries([row], tx))
    })
    return { user, temporaryPassword }
  } catch (err) {
    throw mapUniqueViolation(err)
  }
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&')

export const USER_SORTS = ['name', 'email', 'isActive'] as const
// Status ascending is Aktif first, as the labels read
const SORT_COLUMNS = { name: users.name, email: users.email, isActive: sql`not ${users.isActive}` }

export async function listUsers(q: { search?: string; role?: Role; isActive?: boolean; page: number; pageSize: number; sort?: (typeof USER_SORTS)[number]; dir?: 'asc' | 'desc' }) {
  const term = q.search?.trim() ? `%${escapeLike(q.search.trim())}%` : undefined
  const where = and(
    term ? or(ilike(users.name, term), ilike(users.email, term)) : undefined,
    q.role ? exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, q.role)))) : undefined,
    q.isActive === undefined ? undefined : eq(users.isActive, q.isActive),
  )
  const { total } = firstRow(await db.select({ total: count() }).from(users).where(where))
  const rows = await db.select().from(users).where(where).orderBy(...sortedFirst(q.sort && SORT_COLUMNS[q.sort], q.dir), asc(users.name), asc(users.id)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: await summaries(rows), page: q.page, pageSize: q.pageSize, total }
}

// A dosen who still supervises students in magang can't be switched off or lose the role: those students would be left
// with a dosen pembimbing who can no longer act. Admin Sistem can't change it; the message names the students and who
// does, and `details.students` lets it be forwarded.
async function assertNotSupervising(tx: DbOrTx, id: string): Promise<void> {
  // Their running magang: a student is Training while one is
  const supervised = await tx.select({ nim: students.nim, name: users.name }).from(magang)
    .innerJoin(studentProfiles, eq(studentProfiles.id, magang.studentProfileId)).innerJoin(students, eq(students.id, studentProfiles.studentId)).innerJoin(users, eq(users.id, students.userId))
    .where(and(eq(magang.supervisorId, id), isNull(magang.endedAs))).orderBy(asc(users.name), asc(students.nim))
  if (supervised.length) {
    throw new AppError(409, 'STILL_SUPERVISING', `Minta Staf Akademik mengganti dosen pembimbing ${supervised.length} mahasiswa ini di halaman Magang: ${supervised.map((s) => s.name).join(', ')}.`, { students: supervised })
  }
}

// A dosen who still teaches a class of a term that isn't over can't be switched off or lose the role either: the class
// would keep a dosen who can no longer act (the owner, 2026-11-20). Staf Akademik replaces them on each class first.
async function assertNotTeaching(tx: DbOrTx, id: string): Promise<void> {
  const teaching = await tx.select({ code: courses.code, name: courses.name, jurusanCode: jurusan.code, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label })
    .from(offeringLecturers)
    .innerJoin(classOfferings, eq(classOfferings.id, offeringLecturers.offeringId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(and(eq(offeringLecturers.userId, id), isNull(terms.closedAt), isNull(classOfferings.cancelledAt)))
    .orderBy(asc(courses.code))
  // A dosen pengganti on a meeting still to come counts too (pertemuan)
  const subbing = await tx.selectDistinct({ code: courses.code, name: courses.name, jurusanCode: jurusan.code, intakeYear: cohorts.intakeYear, intakeWave: cohorts.intakeWave, label: cohorts.label })
    .from(meetingLecturers)
    .innerJoin(classMeetings, eq(classMeetings.id, meetingLecturers.meetingId))
    .innerJoin(classOfferings, eq(classOfferings.id, classMeetings.offeringId))
    .innerJoin(terms, eq(terms.id, classOfferings.termId))
    .innerJoin(courses, eq(courses.id, classOfferings.courseId))
    .innerJoin(cohorts, eq(cohorts.id, classOfferings.cohortId))
    .innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId))
    .where(and(eq(meetingLecturers.userId, id), stillToCome(new Date()), isNull(terms.closedAt), isNull(classOfferings.cancelledAt)))
  for (const s of subbing) if (!teaching.some((t) => t.code === s.code && t.label === s.label && t.intakeYear === s.intakeYear && t.intakeWave === s.intakeWave && t.jurusanCode === s.jurusanCode)) teaching.push(s)
  if (teaching.length) {
    const classes = teaching.map((t) => `${t.code} ${t.name} (${t.label})`)
    throw new AppError(409, 'STILL_TEACHING', `Minta Staf Akademik mengganti dosen pengampu ${teaching.length} kelas kuliah ini dulu: ${classes.join(', ')}.`, { classes })
  }
}

// Taken before any user row lock, so two admins taking each other's role wait in turn instead of deadlocking
const lockAdmins = (tx: DbOrTx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('admin_sistem'))`)
// Its own statement after lockAdmins, so it sees the removal the lock waited for
async function assertNotLastAdmin(tx: DbOrTx, id: string) {
  const admins = await tx.select({ id: users.id }).from(users).innerJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(userRoles.role, 'admin_sistem'), eq(users.isActive, true)))
  if (admins.length === 1 && admins[0]?.id === id) throw new AppError(400, 'LAST_ADMIN', 'Akun ini satu-satunya Admin Sistem yang aktif. Jadikan akun lain Admin Sistem dulu.')
}

export async function updateUser(
  id: string,
  patch: { name?: string; email?: string; isActive?: boolean },
  actor: Actor,
): Promise<UserSummary> {
  if (patch.isActive === false && actor.id === id) throw new AppError(400, 'CANNOT_DEACTIVATE_SELF', 'Anda tidak dapat menonaktifkan akun sendiri')
  const email = patch.email === undefined ? undefined : normalizeEmail(patch.email)
  // Told to the old address once the change committed (SAK-71)
  let notice: OldAddressNotice | null = null
  try {
    const updated = await db.transaction(async (tx) => {
      if (patch.isActive === false) await lockAdmins(tx)
      const [current] = await tx.select().from(users).where(eq(users.id, id)).for('update')
      if (!current) throw notFound()
      if (email !== undefined && (await emailInUse(tx, email, id))) throw emailTaken()
      if (patch.isActive === false && current.isActive) {
        await assertNotLastAdmin(tx, id)
        await assertNotSupervising(tx, id)
        await assertNotTeaching(tx, id)
      }

      const changes = { name: patch.name, email, isActive: patch.isActive }
      const keys = (Object.keys(changes) as (keyof typeof changes)[]).filter((k) => changes[k] !== undefined)
      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = Object.fromEntries(keys.map((k) => [k, changes[k]]))
      const row = firstRow(await tx.update(users).set({ ...after, updatedAt: new Date() }).where(eq(users.id, id)).returning())
      if (patch.isActive === false) await revokeUserSessions(id, {}, tx)
      if (email !== undefined && email !== current.email) {
        const moved = await emailMoved(tx, id, current.email)
        Object.assign(after, moved.audit)
        notice = moved.notice
      }
      await recordAudit({ actorId: actor.id, action: 'user.updated', entityType: 'user', entityId: id, before, after, ip: actor.ip }, tx)
      return firstRow(await summaries([row], tx))
    })
    if (notice) void noticeOldAddress(notice)
    return updated
  } catch (err) {
    throw mapUniqueViolation(err)
  }
}

export async function setUserRoles(id: string, roles: Role[], actor: Actor): Promise<UserSummary> {
  const next = inRolesOrder(roles)
  if (!next.length) throw new AppError(422, 'VALIDATION_ERROR', 'Data tidak valid')
  if (actor.id === id && !next.includes('admin_sistem')) {
    throw new AppError(400, 'CANNOT_REMOVE_OWN_ADMIN', 'Anda tidak dapat mencabut peran Admin Sistem dari akun sendiri')
  }
  return db.transaction(async (tx) => {
    if (!next.includes('admin_sistem')) await lockAdmins(tx)
    const [current] = await tx.select().from(users).where(eq(users.id, id)).for('update')
    if (!current) throw notFound()
    const before = inRolesOrder((await tx.select().from(userRoles).where(eq(userRoles.userId, id))).map((r) => r.role))
    // A student role comes with student data, made on the Mahasiswa page; here it is only kept where it is (SAK-86)
    const added = next.filter((r) => !before.includes(r) && !(EMPLOYEE_ROLES as readonly Role[]).includes(r))
    if (added.length) throw new AppError(422, 'STUDENT_ROLE_ELSEWHERE', 'Peran Mahasiswa dan Calon Mahasiswa diberikan lewat halaman Mahasiswa, bersama data mahasiswanya.')
    if (before.includes('admin_sistem') && !next.includes('admin_sistem')) await assertNotLastAdmin(tx, id)
    if (before.includes('dosen') && !next.includes('dosen')) {
      await assertNotSupervising(tx, id)
      await assertNotTeaching(tx, id)
      // The mata kuliah list belongs to the Dosen role; left behind it would show and could no longer be edited
      await tx.delete(employeeCourses).where(eq(employeeCourses.userId, id))
    }
    await tx.delete(userRoles).where(eq(userRoles.userId, id))
    await tx.insert(userRoles).values(next.map((role) => ({ userId: id, role })))
    await recordAudit({ actorId: actor.id, action: 'user.roles_changed', entityType: 'user', entityId: id, before: { roles: before }, after: { roles: next }, ip: actor.ip }, tx)
    return firstRow(await summaries([current], tx))
  })
}

/** sendEmail: also emails the new password to the account's own address. The admin sees it once either way */
export async function resetUserPassword(id: string, input: { sendEmail?: boolean }, actor: Actor): Promise<{ temporaryPassword: string; emailStatus: EmailStatus }> {
  // Resetting revokes every session, which would lock the caller out of their own account
  if (actor.id === id) throw new AppError(400, 'CANNOT_RESET_SELF', 'Anda tidak dapat mereset kata sandi akun sendiri. Gunakan menu Ganti Kata Sandi.')
  const { temporaryPassword, passwordHash } = await newTemporaryPassword()
  const account = await db.transaction(async (tx) => {
    // Locked first, so a role added or removed at the same moment can't slip past the check below
    const [user] = await tx.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, id)).for('update')
    if (!user) throw notFound()
    // A student's temporary password only reaches their own email (Aktifkan akun login, Kirim ulang), never a screen
    // (ARCHITECTURE section 7, SAK-22). A student who is also a pegawai keeps the reset.
    const roles = (await tx.select({ role: userRoles.role }).from(userRoles).where(eq(userRoles.userId, id))).map((r) => r.role)
    if (roles.includes('mahasiswa') && !roles.some((r) => (EMPLOYEE_ROLES as readonly string[]).includes(r)))
      throw new AppError(409, 'STUDENT_PASSWORD_BY_EMAIL', 'Kata sandi mahasiswa hanya dikirim ke email mahasiswa sendiri. Buka Mahasiswa, centang mahasiswa itu saja, lalu Aktifkan akun login dengan Kirim ulang. Itu juga untuk mahasiswa yang lupa kata sandinya.')
    if (input.sendEmail && !user.email) throw new AppError(409, 'NO_EMAIL', 'Akun ini belum punya email, jadi kata sandinya tidak bisa dikirim. Reset tanpa mengirim email, lalu berikan kata sandinya langsung.')
    await tx.update(users).set({ passwordHash, mustChangePassword: true, passwordSetAt: new Date(), updatedAt: new Date() }).where(eq(users.id, id))
    await revokeUserSessions(id, {}, tx)
    // An emailed password's row records the address it goes to (ARCHITECTURE 7.2)
    const after = input.sendEmail && getMailer() ? { email: user.email } : undefined
    await recordAudit({ actorId: actor.id, action: 'user.password_reset', entityType: 'user', entityId: id, after, ip: actor.ip }, tx)
    return user
  })
  // After the commit: the reset stands whether or not the email goes out
  const emailStatus = input.sendEmail && account.email ? await emailTemporaryPassword({ userId: id, name: account.name, email: account.email }, temporaryPassword, PASSWORD_RESET) : 'not_requested'
  return { temporaryPassword, emailStatus }
}

/**
 * A temporary password not yet used went to the account's old email: a new email ends it and the sessions it opened, so
 * a password sent to a wrong address stops working once the address is corrected (SAK-72). The account goes back to
 * Belum aktif and gets a new one at the new address. A password the user chose stays. True when one was ended.
 */
async function endTemporaryPassword(tx: DbOrTx, userId: string): Promise<boolean> {
  const ended = await tx.update(users).set({ passwordHash: UNUSABLE_PASSWORD_HASH, updatedAt: new Date() })
    .where(and(eq(users.id, userId), eq(users.mustChangePassword, true), ne(users.passwordHash, UNUSABLE_PASSWORD_HASH))).returning({ id: users.id })
  if (ended.length) await revokeUserSessions(userId, {}, tx)
  return ended.length > 0
}

/**
 * The notice for the old address when an account whose password its owner chose gets a new email (SAK-71): a new
 * password sent there would take the account over. Null for an account with no password of its own, whose temporary
 * one endTemporaryPassword ends instead.
 */
async function oldAddressNotice(tx: DbOrTx, userId: string, oldEmail: string | null): Promise<OldAddressNotice | null> {
  if (!oldEmail) return null
  const [u] = await tx.select({ name: users.name, hash: users.passwordHash, mustChange: users.mustChangePassword }).from(users).where(eq(users.id, userId))
  return u && u.hash !== UNUSABLE_PASSWORD_HASH && !u.mustChange ? { userId, name: u.name, oldEmail, changedAt: new Date() } : null
}

/**
 * What a new email brings with it, the same from every page that changes one (Pengguna, Pegawai, Mahasiswa, Data diri).
 * Called after the email is saved, inside its transaction. `audit` goes in the change's audit row (after); the caller
 * sends `notice` (noticeOldAddress) once the change committed.
 */
export async function emailMoved(tx: DbOrTx, userId: string, oldEmail: string | null): Promise<{ audit: { temporaryPasswordEnded?: true }; notice: OldAddressNotice | null }> {
  const ended = await endTemporaryPassword(tx, userId)
  return { audit: ended ? { temporaryPasswordEnded: true } : {}, notice: await oldAddressNotice(tx, userId, oldEmail) }
}
