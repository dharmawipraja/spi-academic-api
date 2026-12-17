import { and, asc, eq, exists, inArray, ne } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../db/errors.ts'
import { Email, Name, Phone } from '../../lib/fields.ts'
import { newTemporaryPassword } from '../../lib/passwords.ts'
import { buildSheet, importFailed, parseRows } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import type { Actor, EmployeeRole, Role } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { emailTemporaryPassword, noticeOldAddress } from '../users/account-email.ts'
import type { EmailStatus, OldAddressNotice } from '../users/account-email.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { userRoles, users } from '../auth/schema.ts'
import { endTemporaryPassword, insertAccount, oldAddressNotice, updateUser } from '../users/service.ts'
import { courses } from '../courses/schema.ts'
import { employeeCourses, employeeProfiles } from './schema.ts'

export const EmployeeSummary = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  employeeNumber: z.string().nullable(),
  position: z.string().nullable(),
  roles: z.array(z.enum(EMPLOYEE_ROLES)),
  // Dosen is the account's only role, any role counted (a mahasiswa one too): only then may Staf Akademik switch it (SAK-85)
  dosenOnly: z.boolean(),
  isActive: z.boolean(),
  // The mata kuliah a dosen teaches, by code
  courses: z.array(z.object({ id: z.string(), code: z.string(), name: z.string() })),
}).openapi('EmployeeSummary')
export type EmployeeSummary = z.infer<typeof EmployeeSummary>

const notFound = () => new AppError(404, 'EMPLOYEE_NOT_FOUND', 'Pegawai tidak ditemukan')
const notALecturer = () => new AppError(400, 'NOT_A_LECTURER', 'Mata kuliah hanya untuk pegawai dengan peran Dosen')
const numberTaken = () => new AppError(409, 'EMPLOYEE_NUMBER_TAKEN', 'NIP sudah digunakan')
const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Email sudah digunakan')

// Races past the pre-checks land on these unique constraints
const mapPgError = (err: unknown): unknown => {
  const { code, constraint } = pgError(err)
  if (code !== '23505') return err
  if (constraint === 'employee_profiles_employeeNumber_unique') return numberTaken()
  if (constraint === 'users_email_unique') return emailTaken()
  return err
}

export const ROLE_LABELS: Record<EmployeeRole, string> = {
  admin_sistem: 'Admin Sistem',
  staf_akademik: 'Staf Akademik',
  pimpinan: 'Pimpinan',
  dosen: 'Dosen',
}

// Employee roles in ROLES order (EMPLOYEE_ROLES already is)
const inRolesOrder = (held: Iterable<string>): EmployeeRole[] => {
  const set = new Set(held)
  return EMPLOYEE_ROLES.filter((r) => set.has(r))
}

export const hasEmployeeRole = (userId: typeof users.id) =>
  exists(db.select().from(userRoles).where(and(eq(userRoles.userId, userId), inArray(userRoles.role, EMPLOYEE_ROLES))))

export async function summaries(where: ReturnType<typeof and>, tx: DbOrTx, page?: { limit: number; offset: number }, order: SQL[] = [asc(users.name), asc(users.id)]): Promise<EmployeeSummary[]> {
  const query = tx
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      phone: users.phone,
      employeeNumber: employeeProfiles.employeeNumber,
      position: employeeProfiles.position,
      isActive: users.isActive,
    })
    .from(users)
    .leftJoin(employeeProfiles, eq(employeeProfiles.userId, users.id))
    .where(where)
    .orderBy(...order)
  const rows = await (page ? query.limit(page.limit).offset(page.offset) : query)
  if (!rows.length) return []
  const ids = rows.map((r) => r.userId)
  const [roleRows, courseRows] = await Promise.all([
    tx.select().from(userRoles).where(inArray(userRoles.userId, ids)),
    tx
      .select({ userId: employeeCourses.userId, id: courses.id, code: courses.code, name: courses.name })
      .from(employeeCourses)
      .innerJoin(courses, eq(courses.id, employeeCourses.courseId))
      .where(inArray(employeeCourses.userId, ids))
      .orderBy(asc(courses.code)),
  ])
  return rows.map((r) => ({
    ...r,
    roles: inRolesOrder(roleRows.filter((x) => x.userId === r.userId).map((x) => x.role)),
    dosenOnly: roleRows.filter((x) => x.userId === r.userId).every((x) => x.role === 'dosen'),
    courses: courseRows.filter((x) => x.userId === r.userId).map(({ id, code, name }) => ({ id, code, name })),
  }))
}

const load = async (userId: string, tx: DbOrTx = db) => (await summaries(and(eq(users.id, userId), hasEmployeeRole(users.id)), tx))[0]

// Replaces a dosen's mata kuliah; ids are deduped, and one that isn't a course is a validation error
async function writeCourses(tx: DbOrTx, userId: string, courseIds: string[]): Promise<void> {
  const ids = [...new Set(courseIds)]
  if (ids.length && (await tx.select({ id: courses.id }).from(courses).where(inArray(courses.id, ids))).length !== ids.length) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Ada mata kuliah yang tidak ditemukan. Muat ulang halaman, lalu pilih lagi.')
  }
  await tx.delete(employeeCourses).where(eq(employeeCourses.userId, userId))
  if (ids.length) await tx.insert(employeeCourses).values(ids.map((courseId) => ({ userId, courseId })))
}

const numberInUse = async (tx: DbOrTx, employeeNumber: string, exceptUserId?: string) =>
  (await tx.select({ id: employeeProfiles.userId }).from(employeeProfiles).where(and(eq(employeeProfiles.employeeNumber, employeeNumber), exceptUserId ? ne(employeeProfiles.userId, exceptUserId) : undefined))).length > 0

export async function createEmployee(
  input: { name: string; email: string; phone?: string | null; employeeNumber?: string | null; position?: string | null; roles: EmployeeRole[]; courseIds?: string[]; sendEmail?: boolean },
  actor: Actor,
): Promise<{ employee: EmployeeSummary; temporaryPassword: string; emailStatus: EmailStatus }> {
  const { temporaryPassword, passwordHash } = await newTemporaryPassword()
  const email = normalizeEmail(input.email)
  if (input.courseIds?.length && !input.roles.includes('dosen')) throw notALecturer()
  let employee: EmployeeSummary
  try {
    employee = await db.transaction(async (tx) => {
      if (input.employeeNumber && (await numberInUse(tx, input.employeeNumber))) throw numberTaken()
      const id = await insertAccount(tx, { name: input.name, email, phone: input.phone, roles: inRolesOrder(input.roles), passwordHash }, actor)
      if (input.employeeNumber || input.position) await tx.insert(employeeProfiles).values({ userId: id, employeeNumber: input.employeeNumber || null, position: input.position || null })
      if (input.courseIds?.length) await writeCourses(tx, id, input.courseIds)
      return (await load(id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
  // After the commit, outside the transaction: the account exists whether or not the email goes out
  const emailStatus = input.sendEmail === false ? 'not_requested' : await emailTemporaryPassword({ userId: employee.userId, name: employee.name, email }, temporaryPassword)
  return { employee, temporaryPassword, emailStatus }
}

export async function updateEmployee(
  userId: string,
  patch: { name?: string; email?: string; phone?: string | null; employeeNumber?: string | null; position?: string | null },
  actor: Actor,
): Promise<EmployeeSummary> {
  const wanted = { name: patch.name, email: patch.email && normalizeEmail(patch.email), phone: patch.phone, employeeNumber: patch.employeeNumber || (patch.employeeNumber === undefined ? undefined : null), position: patch.position || (patch.position === undefined ? undefined : null) }
  // Told to the old address once the change committed (SAK-71)
  let notice: OldAddressNotice | null = null
  try {
    const updated = await db.transaction(async (tx) => {
      const [user] = await tx.select().from(users).where(and(eq(users.id, userId), hasEmployeeRole(users.id))).for('update')
      if (!user) throw notFound()
      const [profile] = await tx.select().from(employeeProfiles).where(eq(employeeProfiles.userId, userId))
      const current = { name: user.name, email: user.email, phone: user.phone, employeeNumber: profile?.employeeNumber ?? null, position: profile?.position ?? null }
      const keys = (Object.keys(wanted) as (keyof typeof wanted)[]).filter((k) => wanted[k] !== undefined && wanted[k] !== current[k])
      if (!keys.length) return (await load(userId, tx))!

      if (keys.includes('email')) {
        const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.email, wanted.email!), ne(users.id, userId)))
        if (taken) throw emailTaken()
      }
      if (keys.includes('employeeNumber') && wanted.employeeNumber && (await numberInUse(tx, wanted.employeeNumber, userId))) throw numberTaken()

      const userKeys = keys.filter((k) => k === 'name' || k === 'email' || k === 'phone')
      if (userKeys.length) await tx.update(users).set({ ...Object.fromEntries(userKeys.map((k) => [k, wanted[k]])), updatedAt: new Date() }).where(eq(users.id, userId))
      const profileKeys = keys.filter((k) => k === 'employeeNumber' || k === 'position')
      if (profileKeys.length) {
        const values = Object.fromEntries(profileKeys.map((k) => [k, wanted[k]]))
        await tx.insert(employeeProfiles).values({ userId, ...values }).onConflictDoUpdate({ target: employeeProfiles.userId, set: { ...values, updatedAt: new Date() } })
      }
      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = Object.fromEntries(keys.map((k) => [k, wanted[k]]))
      // A temporary password not yet used went to the old address (SAK-72)
      if (keys.includes('email')) {
        if (await endTemporaryPassword(tx, userId)) Object.assign(after, { temporaryPasswordEnded: true })
        notice = await oldAddressNotice(tx, userId, current.email)
      }
      await recordAudit({ actorId: actor.id, action: 'employee.updated', entityType: 'employee', entityId: userId, before, after, ip: actor.ip }, tx)
      return (await load(userId, tx))!
    })
    if (notice) void noticeOldAddress(notice)
    return updated
  } catch (err) {
    throw mapPgError(err)
  }
}

/** The actor's roles decide what they may reach: without Admin Sistem only dosen exist for them (404 otherwise). */
type Viewer = Actor & { roles: Role[] }
export const isAdmin = (viewer: { roles: Role[] }) => viewer.roles.includes('admin_sistem')

export async function setEmployeeCourses(userId: string, courseIds: string[], actor: Viewer): Promise<EmployeeSummary> {
  return db.transaction(async (tx) => {
    const [user] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, userId), hasEmployeeRole(users.id))).for('update')
    if (!user) throw notFound()
    const before = await load(userId, tx)
    if (!before) throw notFound()
    if (!before.roles.includes('dosen')) throw isAdmin(actor) ? notALecturer() : notFound()
    await writeCourses(tx, userId, courseIds)
    const after = (await load(userId, tx))!
    await recordAudit({ actorId: actor.id, action: 'employee.courses_set', entityType: 'employee', entityId: userId, before: { courses: before.courses.map((c) => c.code) }, after: { courses: after.courses.map((c) => c.code) }, ip: actor.ip }, tx)
    return after
  })
}

// Staf Akademik switches only dosen-only accounts: Nonaktif ends the whole login, which for any other role is Admin Sistem's call.
// The rules on switching off (not yourself, not while teaching or supervising, sessions revoked) live in updateUser.
// shortcut: the role check reads before updateUser's transaction, so a role added in that instant slips past; fine at SPI's size.
export async function setEmployeeStatus(userId: string, isActive: boolean, actor: Viewer): Promise<EmployeeSummary> {
  // Every role the account holds, not only the employee ones load() shows: a dosen who is also a mahasiswa is not dosen-only
  const roles = (await db.select({ role: userRoles.role }).from(userRoles).where(eq(userRoles.userId, userId))).map((r) => r.role)
  const employee = await load(userId)
  if (!employee || (!isAdmin(actor) && !roles.includes('dosen'))) throw notFound()
  if (!isAdmin(actor) && roles.length !== 1) throw new AppError(403, 'STATUS_ADMIN_ONLY', 'Status akun ini diubah oleh Admin Sistem')
  try {
    await updateUser(userId, { isActive }, actor)
  } catch (err) {
    // The shared messages ask the admin to get Staf Akademik to replace the dosen; Staf Akademik (even one who is also admin) does that themselves
    if (err instanceof AppError && actor.roles.includes('staf_akademik')) {
      if (err.code === 'STILL_TEACHING') {
        const { classes } = err.details as { classes: string[] }
        throw new AppError(409, err.code, `Ganti dulu dosen pengampu ${classes.length} kelas kuliah ini: ${classes.join(', ')}.`, err.details)
      }
      if (err.code === 'STILL_SUPERVISING') {
        const { students } = err.details as { students: { name: string }[] }
        throw new AppError(409, err.code, `Ganti dulu dosen pembimbing ${students.length} mahasiswa ini di halaman Magang: ${students.map((x) => x.name).join(', ')}.`, err.details)
      }
    }
    throw err
  }
  return (await load(userId))!
}

export const EMPLOYEE_COLUMNS: readonly Column[] = [
  { key: 'name', header: 'Nama', example: 'Budi Santoso' },
  { key: 'email', header: 'Email', example: 'budi@contoh.com' },
  { key: 'phone', header: 'No HP', example: '081234567890', text: true },
  // Blank in the example: an example NIP copied into real data would be stored as that person's NIP
  { key: 'employeeNumber', header: 'NIP', example: '', text: true },
  { key: 'position', header: 'Jabatan', example: 'Dosen Tetap' },
  { key: 'roles', header: 'Peran', example: 'Dosen; Staf Akademik' },
]

const ACCOUNT_COLUMNS: readonly Column[] = [
  { key: 'name', header: 'Nama', example: '', text: true },
  { key: 'email', header: 'Email', example: '', text: true },
  { key: 'roles', header: 'Peran', example: '', text: true },
  { key: 'temporaryPassword', header: 'Kata Sandi Sementara', example: '', text: true },
]

// Labels or codes in any case, separated by , or ;
const key = (s: string) => s.toLowerCase().replace(/[\s_]+/g, ' ')
const ROLE_BY_NAME = new Map(EMPLOYEE_ROLES.flatMap((r) => [[key(r), r], [key(ROLE_LABELS[r]), r]] as const))

const RolesCell = z.string().transform((v, ctx) => {
  const names = v.split(/[,;]/).map((s) => s.trim()).filter(Boolean)
  const roles = new Set<EmployeeRole>()
  const unknown: string[] = []
  for (const name of names) {
    const role = ROLE_BY_NAME.get(key(name))
    if (role) roles.add(role)
    else unknown.push(`"${name}"`)
  }
  if (unknown.length) {
    ctx.issues.push({ code: 'custom', message: `Peran ${unknown.join(', ')} tidak dikenal`, input: v })
    return z.NEVER
  }
  if (!roles.size) {
    ctx.issues.push({ code: 'custom', message: 'Wajib diisi', input: v })
    return z.NEVER
  }
  return inRolesOrder(roles)
})

const RowSchema = z.object({
  name: Name,
  email: Email.transform(normalizeEmail),
  phone: Phone.optional(),
  employeeNumber: z.string().trim().max(50).optional(), // same caps as the create and edit routes
  position: z.string().trim().max(200).optional(),
  roles: RolesCell,
})

export async function importEmployees(rows: SheetRow[], actor: Actor, dryRun = false): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, EMPLOYEE_COLUMNS, RowSchema)
  const header = (k: string) => EMPLOYEE_COLUMNS.find((c) => c.key === k)!.header
  const extra: ImportError[] = []

  // NIP and email are checked on every row, even one with other errors, so one upload lists them all (readSheet trims cells)
  // readSheet gives every column, '' when empty
  const emailOf = (values: Record<string, string>) => normalizeEmail(values.email ?? '')
  const nips = rows.flatMap((r) => r.values.employeeNumber || [])
  const emails = rows.map((r) => emailOf(r.values)).filter(Boolean)
  const takenNips = new Set(nips.length ? (await db.select({ n: employeeProfiles.employeeNumber }).from(employeeProfiles).where(inArray(employeeProfiles.employeeNumber, nips))).map((r) => r.n) : [])
  const takenEmails = new Set(emails.length ? (await db.select({ email: users.email }).from(users).where(inArray(users.email, emails))).map((r) => r.email) : [])
  const seenNips = new Set<string>()
  const seenEmails = new Set<string>()
  for (const { row, values } of rows) {
    const nip = values.employeeNumber ?? ''
    const email = emailOf(values)
    if (email && seenEmails.has(email)) extra.push({ row, column: header('email'), message: `Email ${email} muncul lebih dari sekali` })
    else if (email && takenEmails.has(email)) extra.push({ row, column: header('email'), message: 'Email sudah digunakan' })
    if (nip && seenNips.has(nip)) extra.push({ row, column: header('employeeNumber'), message: `NIP ${nip} muncul lebih dari sekali` })
    else if (nip && takenNips.has(nip)) extra.push({ row, column: header('employeeNumber'), message: 'NIP sudah digunakan' })
    seenNips.add(nip)
    seenEmails.add(email)
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], EMPLOYEE_COLUMNS)

  const targets = valid.map((v) => v.data)
  if (dryRun) return { imported: targets.length }
  // Hashing is slow, so it runs before the transaction opens, one at a time so the rest of the API (logins, files) keeps
  // the worker threads argon2 shares with them
  const accounts: { t: (typeof targets)[number]; password: Awaited<ReturnType<typeof newTemporaryPassword>> }[] = []
  for (const t of targets) accounts.push({ t, password: await newTemporaryPassword() })
  const file = await db.transaction(async (tx) => {
    for (const { t, password } of accounts) {
      const id = await insertAccount(tx, { name: t.name, email: t.email, phone: t.phone, roles: t.roles, passwordHash: password.passwordHash }, actor)
      if (t.employeeNumber || t.position) await tx.insert(employeeProfiles).values({ userId: id, employeeNumber: t.employeeNumber || null, position: t.position || null })
    }
    await recordAudit({ actorId: actor.id, action: 'employee.imported', entityType: 'employee', after: { count: targets.length }, ip: actor.ip }, tx)
    // Built before commit: the file is the only copy of the passwords, so if it can't be made, no account is kept. Not in
    // the downloads' line (buildSheet), which would hold this transaction open while it waits
    return buildSheet(ACCOUNT_COLUMNS, accounts.map(({ t, password }) => ({
      name: t.name,
      email: t.email,
      roles: t.roles.map((r) => ROLE_LABELS[r]).join(', '),
      temporaryPassword: password.temporaryPassword,
    })))
  })
  return { imported: targets.length, file, filename: 'akun-pegawai.xlsx' }
}
