import { and, asc, count, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { Email, LevelCell, Name, Phone, YearCell } from '../../lib/fields.ts'
import { newTemporaryPassword } from '../../lib/passwords.ts'
import { importFailed, parseRows, writeSheet } from '../../lib/spreadsheet.ts'
import type { Column, ImportError, SheetRow } from '../../lib/spreadsheet.ts'
import type { ImportOutcome } from '../../lib/import-routes.ts'
import { LEVELS } from '../../types.ts'
import type { Actor, Level } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { normalizeEmail } from '../auth/identifier.ts'
import { users } from '../auth/schema.ts'
import { cohorts } from '../cohorts/schema.ts'
import { cohortName } from '../cohorts/service.ts'
import { jurusan } from '../jurusan/schema.ts'
import { insertAccount } from '../users/service.ts'
import { lockNimPrefix, nextNim, nimPrefix } from './nim.ts'
import { cohortMemberships, studentProfiles, studentStatusEnum } from './schema.ts'
import type { StudentStatus } from './schema.ts'

export const StudentSummary = z.object({
  id: z.string(),
  userId: z.string(),
  nim: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  jurusan: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  level: z.enum(LEVELS),
  cohort: z.object({ id: z.string(), name: z.string() }).nullable(),
  status: z.enum(studentStatusEnum.enumValues),
  isActive: z.boolean(),
}).openapi('StudentSummary')
export type StudentSummary = z.infer<typeof StudentSummary>

const notFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const cohortNotFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')
const nimTaken = () => new AppError(409, 'NIM_TAKEN', 'NIM sudah digunakan')
const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Email sudah digunakan')
const anotherActive = () => new AppError(409, 'ANOTHER_PROFILE_ACTIVE', 'Mahasiswa ini sudah punya data aktif lain')

// Races past the pre-checks land on these unique constraints
const mapPgError = (err: unknown): unknown => {
  const { code, constraint } = pgError(err)
  if (code !== '23505') return err
  if (constraint === 'student_profiles_nim_unique') return nimTaken()
  if (constraint === 'users_email_unique') return emailTaken()
  if (constraint === 'student_profiles_one_aktif') return anotherActive()
  return err
}

const openMembership = and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt))

const selectSummaries = (tx: DbOrTx = db) =>
  tx
    .select({
      id: studentProfiles.id,
      userId: studentProfiles.userId,
      nim: studentProfiles.nim,
      name: users.name,
      email: users.email,
      phone: users.phone,
      jurusan: { id: jurusan.id, code: jurusan.code, name: jurusan.name },
      level: studentProfiles.level,
      cohort: { id: cohorts.id, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label },
      status: studentProfiles.status,
      isActive: users.isActive,
    })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(cohortMemberships, openMembership)
    .leftJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))

type SummaryRow = Awaited<ReturnType<typeof selectSummaries>>[number]

// A membership's cohort always has the profile's jurusan: every membership is checked against it
const view = ({ cohort, ...r }: SummaryRow): StudentSummary => ({
  ...r,
  cohort: cohort && { id: cohort.id, name: cohortName({ jurusanCode: r.jurusan.code, ...cohort }) },
})

async function load(id: string, tx: DbOrTx = db): Promise<StudentSummary | undefined> {
  const [row] = await selectSummaries(tx).where(eq(studentProfiles.id, id))
  return row && view(row)
}

export async function listStudents(q: { search?: string; jurusanId?: string; level?: Level; cohortId?: string; status?: StudentStatus; page: number; pageSize: number }) {
  const term = q.search?.trim() ? `%${q.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const where = and(
    term ? or(ilike(users.name, term), ilike(studentProfiles.nim, term), ilike(users.email, term)) : undefined,
    q.jurusanId ? eq(studentProfiles.jurusanId, q.jurusanId) : undefined,
    q.level ? eq(studentProfiles.level, q.level) : undefined,
    q.cohortId ? eq(cohortMemberships.cohortId, q.cohortId) : undefined,
    q.status ? eq(studentProfiles.status, q.status) : undefined,
  )
  const [{ total }] = await db
    .select({ total: count() })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .leftJoin(cohortMemberships, openMembership)
    .where(where)
  const rows = await selectSummaries().where(where).orderBy(asc(studentProfiles.nim)).limit(q.pageSize).offset((q.page - 1) * q.pageSize)
  return { items: rows.map(view), page: q.page, pageSize: q.pageSize, total }
}

type TargetCohort = { id: string; jurusanId: string; level: Level; intakeYear: number; jurusanCode: string }

const cohortColumns = { id: cohorts.id, jurusanId: cohorts.jurusanId, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label, jurusanCode: jurusan.code }

const nimInUse = async (tx: DbOrTx, nim: string) =>
  (await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.nim, nim))).length > 0

// The account, its profile and an open membership, inside the caller's transaction; returns the profile ID
async function insertStudent(
  tx: DbOrTx,
  s: { name: string; email: string | null; phone: string | null; passwordHash: string; nim: string; cohort: TargetCohort },
  actor: Actor,
): Promise<string> {
  const userId = await insertAccount(tx, { name: s.name, email: s.email, phone: s.phone, roles: ['mahasiswa'], passwordHash: s.passwordHash }, actor)
  const [profile] = await tx
    .insert(studentProfiles)
    .values({ userId, nim: s.nim, jurusanId: s.cohort.jurusanId, level: s.cohort.level })
    .returning({ id: studentProfiles.id })
  await tx.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId: s.cohort.id })
  return profile.id
}

export async function createStudent(
  input: { name: string; email?: string | null; phone?: string | null; cohortId: string; nim?: string },
  actor: Actor,
): Promise<{ student: StudentSummary; temporaryPassword: string }> {
  const email = input.email ? normalizeEmail(input.email) : null
  const givenNim = input.nim?.trim().toUpperCase() || undefined
  const { temporaryPassword, passwordHash } = await newTemporaryPassword()
  try {
    const student = await db.transaction(async (tx) => {
      // Shared lock: the cohort can't be deleted before the membership is in
      const [cohort] = await tx.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(eq(cohorts.id, input.cohortId)).for('share')
      if (!cohort) throw cohortNotFound()
      if (givenNim && (await nimInUse(tx, givenNim))) throw nimTaken()
      const nim = givenNim ?? (await nextNim(tx, cohort))
      const id = await insertStudent(tx, { name: input.name, email, phone: input.phone ?? null, passwordHash, nim, cohort }, actor)
      await recordAudit({ actorId: actor.id, action: 'student.created', entityType: 'student', entityId: id, after: { nim, cohortId: cohort.id }, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
    return { student, temporaryPassword }
  } catch (err) {
    throw mapPgError(err)
  }
}

export async function updateStudent(
  id: string,
  patch: { name?: string; email?: string | null; phone?: string | null; cohortId?: string; status?: StudentStatus },
  actor: Actor,
): Promise<StudentSummary> {
  const wanted = { name: patch.name, email: patch.email && normalizeEmail(patch.email), phone: patch.phone, cohortId: patch.cohortId, status: patch.status }
  try {
    return await db.transaction(async (tx) => {
      const [profile] = await tx.select().from(studentProfiles).where(eq(studentProfiles.id, id)).for('update')
      if (!profile) throw notFound()
      const [user] = await tx.select().from(users).where(eq(users.id, profile.userId)).for('update')
      const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
      const current = { name: user.name, email: user.email, phone: user.phone, cohortId: open?.cohortId ?? null, status: profile.status }
      const keys = (Object.keys(wanted) as (keyof typeof wanted)[]).filter((k) => wanted[k] !== undefined && wanted[k] !== current[k])
      if (!keys.length) return (await load(id, tx))!

      if (keys.includes('email') && wanted.email) {
        const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.email, wanted.email), ne(users.id, user.id)))
        if (taken) throw emailTaken()
      }
      if (keys.includes('cohortId')) {
        const [cohort] = await tx.select().from(cohorts).where(eq(cohorts.id, wanted.cohortId!)).for('share')
        if (!cohort) throw cohortNotFound()
        if (cohort.jurusanId !== profile.jurusanId || cohort.level !== profile.level) {
          throw new AppError(400, 'COHORT_MISMATCH', 'Kelas harus sesuai jurusan dan jenjang mahasiswa')
        }
        await tx.update(cohortMemberships).set({ endedAt: sql`now()` }).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
        await tx.insert(cohortMemberships).values({ studentProfileId: id, cohortId: cohort.id })
      }
      if (keys.includes('status')) {
        if (wanted.status === 'aktif') {
          const [other] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(and(eq(studentProfiles.userId, profile.userId), eq(studentProfiles.status, 'aktif'), ne(studentProfiles.id, id)))
          if (other) throw anotherActive()
        }
        await tx.update(studentProfiles).set({ status: wanted.status, updatedAt: new Date() }).where(eq(studentProfiles.id, id))
      }
      const userKeys = keys.filter((k) => k === 'name' || k === 'email' || k === 'phone')
      if (userKeys.length) await tx.update(users).set({ ...Object.fromEntries(userKeys.map((k) => [k, wanted[k]])), updatedAt: new Date() }).where(eq(users.id, user.id))

      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = Object.fromEntries(keys.map((k) => [k, wanted[k]]))
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: id, before, after, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export const STUDENT_COLUMNS: readonly Column[] = [
  { key: 'name', header: 'Nama', example: 'Ayu Lestari' },
  { key: 'email', header: 'Email', example: 'ayu@contoh.com' },
  { key: 'phone', header: 'No HP', example: '081234567890', text: true },
  { key: 'jurusan', header: 'Jurusan', example: 'FBS' },
  { key: 'level', header: 'Jenjang', example: 'D2' },
  { key: 'intakeYear', header: 'Angkatan', example: '2026' },
  { key: 'label', header: 'Kelas', example: 'A' },
  // Blank in the example: an example NIM copied into real data would be stored as that student's NIM
  { key: 'nim', header: 'NIM', example: '', text: true },
]

const ACCOUNT_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '', text: true },
  { key: 'name', header: 'Nama', example: '', text: true },
  { key: 'email', header: 'Email', example: '', text: true },
  { key: 'cohort', header: 'Kelas', example: '', text: true },
  { key: 'temporaryPassword', header: 'Kata Sandi Sementara', example: '', text: true },
]

const RowSchema = z.object({
  name: Name,
  email: Email.transform(normalizeEmail).optional(),
  phone: Phone.optional(),
  jurusan: z.string().trim().toUpperCase().min(1),
  level: LevelCell,
  intakeYear: YearCell,
  label: z.string().trim().toUpperCase().min(1),
  nim: z.string().trim().toUpperCase().optional(),
})

export async function importStudents(rows: SheetRow[], actor: Actor): Promise<ImportOutcome> {
  const { valid, errors } = parseRows(rows, STUDENT_COLUMNS, RowSchema)
  const header = (key: string) => STUDENT_COLUMNS.find((c) => c.key === key)!.header
  const extra: ImportError[] = []

  // NIM and email are checked on every row, even one with other errors, so one upload lists them all (readSheet trims cells)
  const nimOf = (values: Record<string, string>) => values.nim.toUpperCase()
  const emailOf = (values: Record<string, string>) => normalizeEmail(values.email)
  const nims = rows.map((r) => nimOf(r.values)).filter(Boolean)
  const emails = rows.map((r) => emailOf(r.values)).filter(Boolean)
  const takenNims = new Set(nims.length ? (await db.select({ nim: studentProfiles.nim }).from(studentProfiles).where(inArray(studentProfiles.nim, nims))).map((r) => r.nim) : [])
  const takenEmails = new Set(emails.length ? (await db.select({ email: users.email }).from(users).where(inArray(users.email, emails))).map((r) => r.email) : [])
  const seenNims = new Set<string>()
  const seenEmails = new Set<string>()
  for (const { row, values } of rows) {
    const nim = nimOf(values)
    const email = emailOf(values)
    if (nim && seenNims.has(nim)) extra.push({ row, column: header('nim'), message: `NIM ${nim} muncul lebih dari sekali` })
    else if (nim && takenNims.has(nim)) extra.push({ row, column: header('nim'), message: 'NIM sudah digunakan' })
    if (email && seenEmails.has(email)) extra.push({ row, column: header('email'), message: `Email ${email} muncul lebih dari sekali` })
    else if (email && takenEmails.has(email)) extra.push({ row, column: header('email'), message: 'Email sudah digunakan' })
    seenNims.add(nim)
    seenEmails.add(email)
  }

  const years = [...new Set(valid.map((v) => v.data.intakeYear))]
  const cohortRows = years.length ? await db.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(inArray(cohorts.intakeYear, years)) : []
  const cohortByName = new Map(cohortRows.map((c) => [cohortName(c), c]))
  const targets: (z.infer<typeof RowSchema> & { cohort: TargetCohort; cohortName: string })[] = []
  for (const { row, data } of valid) {
    const name = cohortName({ jurusanCode: data.jurusan, ...data })
    const cohort = cohortByName.get(name)
    if (cohort) targets.push({ ...data, cohort, cohortName: name })
    else extra.push({ row, column: header('label'), message: `Kelas ${name} tidak ditemukan` })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], STUDENT_COLUMNS)

  // Hashing is slow, so it runs before the transaction opens
  const passwords = await Promise.all(targets.map(() => newTemporaryPassword()))
  const file = await db.transaction(async (tx) => {
    const nims = targets.map((t) => t.nim)
    const toGenerate = targets.flatMap((t, i) => (t.nim ? [] : [i]))
    // Every prefix is locked up front, in one order, so two imports can't deadlock on each other's NIM locks
    for (const prefix of [...new Set(toGenerate.map((i) => nimPrefix(targets[i].cohort)))].sort()) await lockNimPrefix(tx, prefix)
    // Rows that came with a NIM go first, so the generated ones continue after them
    for (const i of [...targets.keys()].filter((i) => targets[i].nim).concat(toGenerate)) {
      const t = targets[i]
      const nim = (nims[i] = t.nim ?? (await nextNim(tx, t.cohort)))
      await insertStudent(tx, { name: t.name, email: t.email ?? null, phone: t.phone ?? null, passwordHash: passwords[i].passwordHash, nim, cohort: t.cohort }, actor)
    }
    await recordAudit({ actorId: actor.id, action: 'student.imported', entityType: 'student', after: { count: targets.length }, ip: actor.ip }, tx)
    // Built before commit: the file is the only copy of the passwords, so if it can't be made, no account is kept
    return writeSheet(ACCOUNT_COLUMNS, targets.map((t, i) => ({
      nim: nims[i]!,
      name: t.name,
      email: t.email ?? '',
      cohort: t.cohortName,
      temporaryPassword: passwords[i].temporaryPassword,
    })))
  })
  return { imported: targets.length, file, filename: 'akun-mahasiswa.xlsx' }
}
