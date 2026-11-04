import { and, asc, count, eq, exists, ilike, inArray, ne, or } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { Email, Name, Phone } from '../../lib/fields.ts'
import { newTemporaryPassword } from '../../lib/passwords.ts'
import { importFailed, parseRows, writeSheet } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import type { Actor, EmployeeRole } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { userRoles, users } from '../auth/schema.ts'
import { insertAccount } from '../users/service.ts'
import { employeeProfiles } from './schema.ts'

export const EmployeeSummary = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  employeeNumber: z.string().nullable(),
  position: z.string().nullable(),
  roles: z.array(z.enum(EMPLOYEE_ROLES)),
  isActive: z.boolean(),
}).openapi('EmployeeSummary')
export type EmployeeSummary = z.infer<typeof EmployeeSummary>

const notFound = () => new AppError(404, 'EMPLOYEE_NOT_FOUND', 'Pegawai tidak ditemukan')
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

const ROLE_LABELS: Record<EmployeeRole, string> = {
  admin_sistem: 'Admin Sistem',
  staf_akademik: 'Staf Akademik',
  staf_keuangan: 'Staf Keuangan',
  pimpinan: 'Pimpinan',
  dosen: 'Dosen',
}

// Employee roles in ROLES order (EMPLOYEE_ROLES already is)
const inRolesOrder = (held: Iterable<string>): EmployeeRole[] => {
  const set = new Set(held)
  return EMPLOYEE_ROLES.filter((r) => set.has(r))
}

const hasEmployeeRole = (userId: typeof users.id) =>
  exists(db.select().from(userRoles).where(and(eq(userRoles.userId, userId), inArray(userRoles.role, EMPLOYEE_ROLES))))

async function summaries(where: ReturnType<typeof and>, tx: DbOrTx, page?: { limit: number; offset: number }): Promise<EmployeeSummary[]> {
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
    .orderBy(asc(users.name), asc(users.id))
  const rows = await (page ? query.limit(page.limit).offset(page.offset) : query)
  if (!rows.length) return []
  const roleRows = await tx.select().from(userRoles).where(inArray(userRoles.userId, rows.map((r) => r.userId)))
  return rows.map((r) => ({ ...r, roles: inRolesOrder(roleRows.filter((x) => x.userId === r.userId).map((x) => x.role)) }))
}

const load = async (userId: string, tx: DbOrTx = db) => (await summaries(and(eq(users.id, userId), hasEmployeeRole(users.id)), tx))[0]

export async function listEmployees(q: { search?: string; role?: EmployeeRole; page: number; pageSize: number }) {
  const term = q.search?.trim() ? `%${q.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const where = and(
    hasEmployeeRole(users.id),
    term ? or(ilike(users.name, term), ilike(users.email, term), ilike(employeeProfiles.employeeNumber, term)) : undefined,
    q.role ? exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, q.role)))) : undefined,
  )
  const [{ total }] = await db.select({ total: count() }).from(users).leftJoin(employeeProfiles, eq(employeeProfiles.userId, users.id)).where(where)
  const items = await summaries(where, db, { limit: q.pageSize, offset: (q.page - 1) * q.pageSize })
  return { items, page: q.page, pageSize: q.pageSize, total }
}

const numberInUse = async (tx: DbOrTx, employeeNumber: string, exceptUserId?: string) =>
  (await tx.select({ id: employeeProfiles.userId }).from(employeeProfiles).where(and(eq(employeeProfiles.employeeNumber, employeeNumber), exceptUserId ? ne(employeeProfiles.userId, exceptUserId) : undefined))).length > 0

export async function createEmployee(
  input: { name: string; email: string; phone?: string | null; employeeNumber?: string | null; position?: string | null; roles: EmployeeRole[] },
  actor: Actor,
): Promise<{ employee: EmployeeSummary; temporaryPassword: string }> {
  const { temporaryPassword, passwordHash } = await newTemporaryPassword()
  try {
    const employee = await db.transaction(async (tx) => {
      if (input.employeeNumber && (await numberInUse(tx, input.employeeNumber))) throw numberTaken()
      const id = await insertAccount(tx, { name: input.name, email: normalizeEmail(input.email), phone: input.phone, roles: inRolesOrder(input.roles), passwordHash }, actor)
      if (input.employeeNumber || input.position) await tx.insert(employeeProfiles).values({ userId: id, employeeNumber: input.employeeNumber || null, position: input.position || null })
      return (await load(id, tx))!
    })
    return { employee, temporaryPassword }
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function updateEmployee(
  userId: string,
  patch: { name?: string; email?: string; phone?: string | null; employeeNumber?: string | null; position?: string | null },
  actor: Actor,
): Promise<EmployeeSummary> {
  const wanted = { name: patch.name, email: patch.email && normalizeEmail(patch.email), phone: patch.phone, employeeNumber: patch.employeeNumber || (patch.employeeNumber === undefined ? undefined : null), position: patch.position || (patch.position === undefined ? undefined : null) }
  try {
    return await db.transaction(async (tx) => {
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
      await recordAudit({ actorId: actor.id, action: 'employee.updated', entityType: 'employee', entityId: userId, before, after, ip: actor.ip }, tx)
      return (await load(userId, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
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
  for (const name of names) {
    const role = ROLE_BY_NAME.get(key(name))
    if (!role) {
      ctx.issues.push({ code: 'custom', message: `Peran "${name}" tidak dikenal`, input: v })
      return z.NEVER
    }
    roles.add(role)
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

export async function importEmployees(rows: SheetRow[], actor: Actor): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, EMPLOYEE_COLUMNS, RowSchema)
  const header = (k: string) => EMPLOYEE_COLUMNS.find((c) => c.key === k)!.header
  const extra: ImportError[] = []

  // NIP and email are checked on every row, even one with other errors, so one upload lists them all (readSheet trims cells)
  const emailOf = (values: Record<string, string>) => normalizeEmail(values.email)
  const nips = rows.map((r) => r.values.employeeNumber).filter(Boolean)
  const emails = rows.map((r) => emailOf(r.values)).filter(Boolean)
  const takenNips = new Set(nips.length ? (await db.select({ n: employeeProfiles.employeeNumber }).from(employeeProfiles).where(inArray(employeeProfiles.employeeNumber, nips))).map((r) => r.n) : [])
  const takenEmails = new Set(emails.length ? (await db.select({ email: users.email }).from(users).where(inArray(users.email, emails))).map((r) => r.email) : [])
  const seenNips = new Set<string>()
  const seenEmails = new Set<string>()
  for (const { row, values } of rows) {
    const nip = values.employeeNumber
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
  // Hashing is slow, so it runs before the transaction opens
  const passwords = await Promise.all(targets.map(() => newTemporaryPassword()))
  const file = await db.transaction(async (tx) => {
    for (const [i, t] of targets.entries()) {
      const id = await insertAccount(tx, { name: t.name, email: t.email, phone: t.phone, roles: t.roles, passwordHash: passwords[i].passwordHash }, actor)
      if (t.employeeNumber || t.position) await tx.insert(employeeProfiles).values({ userId: id, employeeNumber: t.employeeNumber || null, position: t.position || null })
    }
    await recordAudit({ actorId: actor.id, action: 'employee.imported', entityType: 'employee', after: { count: targets.length }, ip: actor.ip }, tx)
    // Built before commit: the file is the only copy of the passwords, so if it can't be made, no account is kept
    return writeSheet(ACCOUNT_COLUMNS, targets.map((t, i) => ({
      name: t.name,
      email: t.email,
      roles: t.roles.map((r) => ROLE_LABELS[r]).join(', '),
      temporaryPassword: passwords[i].temporaryPassword,
    })))
  })
  return { imported: targets.length, file, filename: 'akun-pegawai.xlsx' }
}
