import { and, asc, count, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import type { DbOrTx } from '../../db/client.ts'
import { AppError } from '../../lib/errors.ts'
import { pgError } from '../../lib/db-errors.ts'
import { Email, GenderCell, Name, Nim, Phone, ProgramCell, RupiahCell, StatusCell, TermCell, YearCell } from '../../lib/fields.ts'
import { newTemporaryPassword } from '../../lib/passwords.ts'
import { importFailed, parseRows } from '../../lib/spreadsheet.ts'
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
import { termKindEnum } from '../terms/schema.ts'
import { insertAccount } from '../users/service.ts'
import { CURRENT_STATUSES, GENDER_LABELS, STUDENT_STATUS_LABELS, TERM_LABELS, cohortMemberships, genderEnum, studentProfiles, studentStatusEnum } from './schema.ts'
import type { Gender, StudentStatus } from './schema.ts'

export const StudentSummary = z.object({
  id: z.string(),
  userId: z.string(),
  nim: z.string(),
  name: z.string(),
  gender: z.enum(genderEnum.enumValues),
  intakeYear: z.number().int(),
  intakeTerm: z.enum(termKindEnum.enumValues),
  level: z.enum(LEVELS),
  jurusan: z.object({ id: z.string(), code: z.string(), name: z.string() }),
  status: z.enum(studentStatusEnum.enumValues),
  outstandingBalance: z.number().int(),
  balanceUpdatedAt: z.string().nullable(),
  balanceUpdatedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  cohort: z.object({ id: z.string(), name: z.string() }).nullable(),
  isActive: z.boolean(),
}).openapi('StudentSummary')
export type StudentSummary = z.infer<typeof StudentSummary>

const notFound = () => new AppError(404, 'STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan')
const cohortNotFound = () => new AppError(404, 'COHORT_NOT_FOUND', 'Kelas tidak ditemukan')
const jurusanNotFound = () => new AppError(404, 'JURUSAN_NOT_FOUND', 'Jurusan tidak ditemukan')
const nimTaken = () => new AppError(409, 'NIM_TAKEN', 'NIM sudah digunakan')
const emailTaken = () => new AppError(409, 'EMAIL_TAKEN', 'Email sudah digunakan')
const anotherActive = () => new AppError(409, 'ANOTHER_PROFILE_ACTIVE', 'Mahasiswa ini sudah punya data lain yang berstatus In house, Training atau Cuti')
const cohortMismatch = () => new AppError(400, 'COHORT_MISMATCH', 'Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa')

// Races past the pre-checks land on these unique constraints
const mapPgError = (err: unknown): unknown => {
  const { code, constraint } = pgError(err)
  if (code !== '23505') return err
  if (constraint === 'student_profiles_nim_unique') return nimTaken()
  if (constraint === 'users_email_unique') return emailTaken()
  if (constraint === 'student_profiles_one_current') return anotherActive()
  return err
}

const openMembership = and(eq(cohortMemberships.studentProfileId, studentProfiles.id), isNull(cohortMemberships.endedAt))
const balanceUpdater = alias(users, 'balance_updater')

const selectSummaries = (tx: DbOrTx = db) =>
  tx
    .select({
      id: studentProfiles.id,
      userId: studentProfiles.userId,
      nim: studentProfiles.nim,
      name: users.name,
      gender: studentProfiles.gender,
      intakeYear: studentProfiles.intakeYear,
      intakeTerm: studentProfiles.intakeTerm,
      level: studentProfiles.level,
      jurusan: { id: jurusan.id, code: jurusan.code, name: jurusan.name },
      status: studentProfiles.status,
      outstandingBalance: studentProfiles.outstandingBalance,
      balanceUpdatedAt: studentProfiles.balanceUpdatedAt,
      balanceUpdatedBy: { id: balanceUpdater.id, name: balanceUpdater.name },
      email: users.email,
      phone: users.phone,
      cohort: { id: cohorts.id, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label },
      isActive: users.isActive,
    })
    .from(studentProfiles)
    .innerJoin(users, eq(users.id, studentProfiles.userId))
    .innerJoin(jurusan, eq(jurusan.id, studentProfiles.jurusanId))
    .leftJoin(balanceUpdater, eq(balanceUpdater.id, studentProfiles.balanceUpdatedById))
    .leftJoin(cohortMemberships, openMembership)
    .leftJoin(cohorts, eq(cohorts.id, cohortMemberships.cohortId))

type SummaryRow = Awaited<ReturnType<typeof selectSummaries>>[number]

// A membership's cohort always matches the profile's jurusan, program and intake year: every membership is checked against them
const view = ({ cohort, balanceUpdatedAt, balanceUpdatedBy, ...r }: SummaryRow): StudentSummary => ({
  ...r,
  balanceUpdatedAt: balanceUpdatedAt?.toISOString() ?? null,
  balanceUpdatedBy: balanceUpdatedBy?.id ? { id: balanceUpdatedBy.id, name: balanceUpdatedBy.name } : null,
  cohort: cohort?.id ? { id: cohort.id, name: cohortName({ jurusanCode: r.jurusan.code, ...cohort }) } : null,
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

type StudentFields = {
  nim: string
  name: string
  gender: Gender
  intakeYear: number
  intakeTerm: 'ganjil' | 'genap'
  level: Level
  jurusanId: string
  status: StudentStatus
  outstandingBalance: number
  email: string | null
  phone: string | null
  cohortId: string | null
}

const cohortColumns = { id: cohorts.id, jurusanId: cohorts.jurusanId, level: cohorts.level, intakeYear: cohorts.intakeYear, label: cohorts.label, jurusanCode: jurusan.code }

const matchesCohort = (c: { jurusanId: string; level: Level; intakeYear: number }, s: { jurusanId: string; level: Level; intakeYear: number }) =>
  c.jurusanId === s.jurusanId && c.level === s.level && c.intakeYear === s.intakeYear

// The account, its profile and, with a kelas, an open membership, inside the caller's transaction; returns the profile ID.
// The password is random and never shown: staff hand out accounts later, so no one knows it.
async function insertStudent(tx: DbOrTx, s: StudentFields & { passwordHash: string }, actor: Actor): Promise<string> {
  const userId = await insertAccount(tx, { name: s.name, email: s.email, phone: s.phone, roles: ['mahasiswa'], passwordHash: s.passwordHash }, actor)
  const [profile] = await tx
    .insert(studentProfiles)
    .values({
      userId,
      nim: s.nim,
      gender: s.gender,
      intakeYear: s.intakeYear,
      intakeTerm: s.intakeTerm,
      jurusanId: s.jurusanId,
      level: s.level,
      status: s.status,
      outstandingBalance: s.outstandingBalance,
      balanceUpdatedAt: new Date(),
      balanceUpdatedById: actor.id,
    })
    .returning({ id: studentProfiles.id })
  if (s.cohortId) await tx.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId: s.cohortId })
  return profile.id
}

export type StudentInput = {
  nim: string
  name: string
  gender: Gender
  intakeYear: number
  intakeTerm: 'ganjil' | 'genap'
  level: Level
  jurusanId: string
  status?: StudentStatus
  outstandingBalance?: number
  email?: string | null
  phone?: string | null
  cohortId?: string | null
}

export async function createStudent(input: StudentInput, actor: Actor): Promise<StudentSummary> {
  const fields: StudentFields = {
    ...input,
    nim: input.nim.trim().toUpperCase(),
    status: input.status ?? 'in_house',
    outstandingBalance: input.outstandingBalance ?? 0,
    email: input.email ? normalizeEmail(input.email) : null,
    phone: input.phone ?? null,
    cohortId: input.cohortId ?? null,
  }
  const { passwordHash } = await newTemporaryPassword()
  try {
    return await db.transaction(async (tx) => {
      // Shared locks: the jurusan and the kelas can't be deleted before the student is in
      const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, fields.jurusanId)).for('share')
      if (!j) throw jurusanNotFound()
      if (fields.cohortId) {
        const [cohort] = await tx.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(eq(cohorts.id, fields.cohortId)).for('share')
        if (!cohort) throw cohortNotFound()
        if (!matchesCohort(cohort, fields)) throw cohortMismatch()
      }
      const [taken] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(eq(studentProfiles.nim, fields.nim))
      if (taken) throw nimTaken()
      const id = await insertStudent(tx, { ...fields, passwordHash }, actor)
      await recordAudit({ actorId: actor.id, action: 'student.created', entityType: 'student', entityId: id, after: fields, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

const USER_KEYS = ['name', 'email', 'phone'] as const

export async function updateStudent(id: string, patch: Partial<StudentFields>, actor: Actor): Promise<StudentSummary> {
  const wanted: Partial<StudentFields> = { ...patch, nim: patch.nim?.trim().toUpperCase(), email: patch.email ? normalizeEmail(patch.email) : patch.email }
  try {
    return await db.transaction(async (tx) => {
      const [profile] = await tx.select().from(studentProfiles).where(eq(studentProfiles.id, id)).for('update')
      if (!profile) throw notFound()
      const [user] = await tx.select().from(users).where(eq(users.id, profile.userId)).for('update')
      const [open] = await tx.select({ cohortId: cohortMemberships.cohortId }).from(cohortMemberships).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
      const current: StudentFields = {
        nim: profile.nim,
        name: user.name,
        gender: profile.gender,
        intakeYear: profile.intakeYear,
        intakeTerm: profile.intakeTerm,
        level: profile.level,
        jurusanId: profile.jurusanId,
        status: profile.status,
        outstandingBalance: profile.outstandingBalance,
        email: user.email,
        phone: user.phone,
        cohortId: open?.cohortId ?? null,
      }
      const keys = (Object.keys(wanted) as (keyof StudentFields)[]).filter((k) => wanted[k] !== undefined && wanted[k] !== current[k])
      if (!keys.length) return (await load(id, tx))!
      const next = { ...current, ...Object.fromEntries(keys.map((k) => [k, wanted[k]])) } as StudentFields

      if (keys.includes('email') && next.email) {
        const [taken] = await tx.select({ id: users.id }).from(users).where(and(eq(users.email, next.email), ne(users.id, user.id)))
        if (taken) throw emailTaken()
      }
      if (keys.includes('nim')) {
        const [taken] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(and(eq(studentProfiles.nim, next.nim), ne(studentProfiles.id, id)))
        if (taken) throw nimTaken()
      }
      if (keys.includes('jurusanId')) {
        const [j] = await tx.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, next.jurusanId)).for('share')
        if (!j) throw jurusanNotFound()
      }
      // The open kelas must still fit after a jurusan, program or tahun masuk change
      const membershipChanged = keys.includes('cohortId')
      if (next.cohortId && (membershipChanged || keys.some((k) => k === 'jurusanId' || k === 'level' || k === 'intakeYear'))) {
        const [cohort] = await tx.select().from(cohorts).where(eq(cohorts.id, next.cohortId)).for('share')
        if (!cohort) throw cohortNotFound()
        if (!matchesCohort(cohort, next)) throw cohortMismatch()
      }
      if (keys.includes('status') && CURRENT_STATUSES.includes(next.status)) {
        const [other] = await tx.select({ id: studentProfiles.id }).from(studentProfiles).where(and(eq(studentProfiles.userId, profile.userId), inArray(studentProfiles.status, [...CURRENT_STATUSES]), ne(studentProfiles.id, id)))
        if (other) throw anotherActive()
      }
      if (membershipChanged) {
        await tx.update(cohortMemberships).set({ endedAt: sql`now()` }).where(and(eq(cohortMemberships.studentProfileId, id), isNull(cohortMemberships.endedAt)))
        if (next.cohortId) await tx.insert(cohortMemberships).values({ studentProfileId: id, cohortId: next.cohortId })
      }

      const profileKeys = keys.filter((k) => k !== 'cohortId' && !(USER_KEYS as readonly string[]).includes(k))
      if (profileKeys.length) {
        const stamp = keys.includes('outstandingBalance') ? { balanceUpdatedAt: new Date(), balanceUpdatedById: actor.id } : {}
        await tx.update(studentProfiles).set({ ...Object.fromEntries(profileKeys.map((k) => [k, next[k]])), ...stamp, updatedAt: new Date() }).where(eq(studentProfiles.id, id))
      }
      const userKeys = keys.filter((k): k is (typeof USER_KEYS)[number] => (USER_KEYS as readonly string[]).includes(k))
      if (userKeys.length) await tx.update(users).set({ ...Object.fromEntries(userKeys.map((k) => [k, next[k]])), updatedAt: new Date() }).where(eq(users.id, user.id))

      const before = Object.fromEntries(keys.map((k) => [k, current[k]]))
      const after = Object.fromEntries(keys.map((k) => [k, next[k]]))
      await recordAudit({ actorId: actor.id, action: 'student.updated', entityType: 'student', entityId: id, before, after, ip: actor.ip }, tx)
      return (await load(id, tx))!
    })
  } catch (err) {
    throw mapPgError(err)
  }
}

export const STUDENT_COLUMNS: readonly Column[] = [
  { key: 'nim', header: 'NIM', example: '26FBS1001', text: true, note: 'Wajib. Nomor dari SPI, tidak boleh sama dengan NIM lain.' },
  { key: 'name', header: 'Nama', example: 'Ayu Lestari' },
  { key: 'gender', header: 'Gender', example: 'Perempuan', options: Object.values(GENDER_LABELS) },
  { key: 'intakeYear', header: 'Tahun masuk', example: '2026', note: 'Tahun angkatan, contoh 2026' },
  { key: 'intakeTerm', header: 'Gelombang', example: 'Genap', options: Object.values(TERM_LABELS) },
  { key: 'level', header: 'Program', example: 'D1', options: ['D1', 'D2', 'D3'] },
  { key: 'jurusan', header: 'Jurusan', example: 'FBS', options: ['FBP', 'FBS', 'HK'] },
  { key: 'status', header: 'Status pendidikan', example: 'In house', options: Object.values(STUDENT_STATUS_LABELS) },
  { key: 'outstandingBalance', header: 'Sisa tagihan', example: '4500000', note: 'Angka rupiah tanpa titik, 0 berarti Lunas' },
  { key: 'email', header: 'Email', example: '', note: 'Boleh kosong' },
  { key: 'phone', header: 'No HP', example: '081234567890', text: true, note: 'Boleh kosong' },
  { key: 'label', header: 'Kelas', example: '', note: 'Boleh kosong. Huruf kelas, contoh A; kelasnya harus sudah ada.' },
]

const RowSchema = z.object({
  nim: Nim,
  name: Name,
  gender: GenderCell,
  intakeYear: YearCell,
  intakeTerm: TermCell,
  level: ProgramCell,
  jurusan: z.string().trim().toUpperCase().min(1),
  status: StatusCell,
  outstandingBalance: RupiahCell,
  email: Email.transform(normalizeEmail).optional(),
  phone: Phone.optional(),
  label: z.string().trim().toUpperCase().min(1).optional(),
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

  const jurusanByCode = new Map((await db.select({ id: jurusan.id, code: jurusan.code }).from(jurusan)).map((j) => [j.code, j.id]))
  const years = [...new Set(valid.filter((v) => v.data.label).map((v) => v.data.intakeYear))]
  const cohortRows = years.length ? await db.select(cohortColumns).from(cohorts).innerJoin(jurusan, eq(jurusan.id, cohorts.jurusanId)).where(inArray(cohorts.intakeYear, years)) : []
  const cohortByName = new Map(cohortRows.map((c) => [cohortName(c), c.id]))
  const targets: StudentFields[] = []
  for (const { row, data } of valid) {
    const jurusanId = jurusanByCode.get(data.jurusan)
    if (!jurusanId) {
      extra.push({ row, column: header('jurusan'), message: 'Jurusan tidak ditemukan' })
      continue
    }
    let cohortId: string | null = null
    if (data.label) {
      const name = cohortName({ jurusanCode: data.jurusan, level: data.level, intakeYear: data.intakeYear, label: data.label })
      cohortId = cohortByName.get(name) ?? null
      if (!cohortId) {
        extra.push({ row, column: header('label'), message: `Kelas ${name} tidak ditemukan` })
        continue
      }
    }
    targets.push({ ...data, jurusanId, cohortId, email: data.email ?? null, phone: data.phone ?? null })
  }
  if (errors.length || extra.length) throw importFailed([...errors, ...extra], STUDENT_COLUMNS)

  // Hashing is slow, so it runs before the transaction opens
  const hashes = await Promise.all(targets.map(() => newTemporaryPassword()))
  await db.transaction(async (tx) => {
    for (const [i, t] of targets.entries()) await insertStudent(tx, { ...t, passwordHash: hashes[i].passwordHash }, actor)
    await recordAudit({ actorId: actor.id, action: 'student.imported', entityType: 'student', after: { count: targets.length }, ip: actor.ip }, tx)
  })
  return { imported: targets.length }
}
