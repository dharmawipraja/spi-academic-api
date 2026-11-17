import { randomUUID } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { and, eq } from 'drizzle-orm'
import ExcelJS from 'exceljs'
import { db } from '../src/db/client.ts'
import { DEFAULT_COURSE_WEIGHTS, courses } from '../src/modules/courses/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { curriculumPackageCourses, curriculumPackages } from '../src/modules/curriculum/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { insertMagang } from '../src/modules/magang/service.ts'
import { partners } from '../src/modules/partners/schema.ts'
import { cohortMemberships, studentProfiles, students } from '../src/modules/students/schema.ts'
import type { AlumniStatus, Gender, StudentStatus } from '../src/modules/students/schema.ts'
import { hashPassword } from '../src/lib/passwords.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import type { AppEnv, Level, Role } from '../src/types.ts'

export { ownerDb } from './owner-db.ts'

export async function createUser(opts: { name?: string; email?: string; password?: string; roles?: Role[]; mustChangePassword?: boolean; isActive?: boolean } = {}) {
  const email = opts.email ?? `${randomUUID()}@test.local`
  const password = opts.password ?? 'rahasia-123'
  const [u] = await db
    .insert(users)
    .values({
      name: opts.name ?? 'Test User',
      email,
      passwordHash: await hashPassword(password),
      mustChangePassword: opts.mustChangePassword ?? false,
      isActive: opts.isActive ?? true,
    })
    .returning({ id: users.id })
  const roles = opts.roles ?? []
  if (roles.length) await db.insert(userRoles).values(roles.map((role) => ({ userId: u.id, role })))
  return { id: u.id, email, password }
}

export function call(
  app: OpenAPIHono<AppEnv>,
  method: string,
  path: string,
  opts: { cookie?: string; json?: unknown; origin?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (opts.origin !== null) headers.Origin = opts.origin ?? 'http://localhost:5173'
  if (opts.cookie) headers.Cookie = opts.cookie
  if (opts.json !== undefined) headers['Content-Type'] = 'application/json'
  return Promise.resolve(app.request(path, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }))
}

export async function loginAs(app: OpenAPIHono<AppEnv>, user: { email: string; password: string }): Promise<string> {
  const res = await call(app, 'POST', '/api/auth/login', { json: { identifier: user.email, password: user.password } })
  if (res.status !== 200) throw new Error(`loginAs failed: ${res.status}`)
  return res.headers.get('set-cookie')!.split(';')[0]
}

export async function cookieFor(app: OpenAPIHono<AppEnv>, role: Role = 'staf_akademik'): Promise<string> {
  return loginAs(app, await createUser({ roles: [role] }))
}

// The first row is the header
export async function sheetFile(rows: ExcelJS.CellValue[][], name = 'data.xlsx'): Promise<File> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  rows.forEach((r) => ws.addRow(r))
  return new File([await wb.xlsx.writeBuffer()], name)
}

export function upload(app: OpenAPIHono<AppEnv>, path: string, opts: { cookie: string; file: File }): Promise<Response> {
  const body = new FormData()
  body.set('file', opts.file)
  return Promise.resolve(app.request(path, { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: opts.cookie }, body }))
}

// First sheet as text, header row included
export async function readXlsx(res: Response): Promise<string[][]> {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(await res.arrayBuffer())
  const out: string[][] = []
  wb.worksheets[0].eachRow({ includeEmpty: false }, (row) => {
    out.push(Array.from({ length: row.cellCount }, (_, i) => row.getCell(i + 1).text))
  })
  return out
}

export async function jurusanId(code: string): Promise<string> {
  const [row] = await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.code, code))
  return row.id
}

export async function makeCourse(code: string, sks = 3): Promise<{ id: string }> {
  const w = DEFAULT_COURSE_WEIGHTS
  const [row] = await db
    .insert(courses)
    .values({ code, name: `Mata Kuliah ${code}`, sks, weightKehadiran: w.kehadiran, weightTugas: w.tugas, weightPraktik: w.praktik, weightUjian: w.ujian })
    .returning({ id: courses.id })
  return row
}

export async function makeCohort(opts: { jurusan?: string; level?: Level; intakeYear?: number; label?: string; currentSemester?: number } = {}): Promise<{ id: string }> {
  const [row] = await db
    .insert(cohorts)
    .values({ jurusanId: await jurusanId(opts.jurusan ?? 'FBS'), level: opts.level ?? 'd2', intakeYear: opts.intakeYear ?? 2026, label: opts.label ?? 'A', currentSemester: opts.currentSemester ?? 1 })
    .returning({ id: cohorts.id })
  return row
}

// The kelas of that jurusan, program and tahun masuk with this label, made when missing: a student needs one to be added.
// An unknown jurusan gets a made-up id, so the API's own 404 for the jurusan still answers first.
export async function kelasFor(s: { jurusanId: string; level: Level; intakeYear: number }, label = 'A'): Promise<string> {
  if (!(await db.select({ id: jurusan.id }).from(jurusan).where(eq(jurusan.id, s.jurusanId))).length) return randomUUID()
  const where = and(eq(cohorts.jurusanId, s.jurusanId), eq(cohorts.level, s.level), eq(cohorts.intakeYear, s.intakeYear), eq(cohorts.label, label))
  const [found] = await db.select({ id: cohorts.id }).from(cohorts).where(where)
  return found?.id ?? (await db.insert(cohorts).values({ ...s, label, currentSemester: 1 }).returning({ id: cohorts.id }))[0].id
}

// A Lanjut program body, with the new program's Angkatan, which the API requires
export async function lanjutBody(o: { level: Level; jurusan?: string; intakeYear?: number }) {
  const intakeYear = o.intakeYear ?? 2027
  return { level: o.level, jurusanId: await jurusanId(o.jurusan ?? 'FBS'), intakeYear, angkatan: intakeYear % 100 }
}

// outstandingBalance is what's left to pay; without a total, the student owes all of it. totalFee null means belum diisi.
const paymentOf = (o: { totalFee?: number | null; outstandingBalance?: number }) => {
  const totalFee = o.totalFee === undefined ? (o.outstandingBalance ?? 0) : o.totalFee
  return { totalFee, paidAmount: totalFee === null ? null : totalFee - (o.outstandingBalance ?? 0) }
}

export async function makePartner(name = 'Hotel A', type: 'hotel' | 'restaurant' = 'hotel'): Promise<{ id: string; name: string }> {
  const [row] = await db.insert(partners).values({ name, type, startDate: '2026-01-01', endDate: '2027-12-31' }).returning({ id: partners.id, name: partners.name })
  return row
}

// A mahasiswa user with a known password, unless userId is given (then email and password are empty).
// With a cohortId the student joins that kelas and takes its jurusan, level and intake year; without one, jurusan and level are required.
// With userId, the user's student row is reused when it exists (another program of the same person, so its NIM, gender and
// payment stay as they are), and made from these options the first time.
// A Training student given both ojtPartnerId and supervisorId gets an ongoing magang from statusSince; otherwise the two are ignored.
export async function makeStudent(opts: {
  nim: string; cohortId?: string; jurusan?: string; level?: Level; email?: string; name?: string; status?: StudentStatus; userId?: string
  gender?: Gender; intakeYear?: number; outstandingBalance?: number; totalFee?: number | null
  ojtPartnerId?: string; supervisorId?: string
  statusSince?: string; alumniStatus?: AlumniStatus; alumniSince?: string; workplace?: string
}): Promise<{ userId: string; studentId: string; profileId: string; email: string; password: string }> {
  const user = opts.userId ? { id: opts.userId, email: '', password: '' } : await createUser({ name: opts.name, email: opts.email, roles: ['mahasiswa'] })
  // Every student has a No HP and an Angkatan, as the API and the database require
  if (!opts.userId) await db.update(users).set({ phone: '081234567890' }).where(eq(users.id, user.id))
  const [cohort] = opts.cohortId ? await db.select().from(cohorts).where(eq(cohorts.id, opts.cohortId)) : [undefined]
  const [student] = (opts.userId ? await db.select({ id: students.id, nim: students.nim }).from(students).where(eq(students.userId, opts.userId)) : [])
  // One NIM per person: a test that passes another would pass for the wrong reason
  if (student && student.nim !== opts.nim) throw new Error(`makeStudent: user ${opts.userId} already has NIM ${student.nim}, not ${opts.nim}`)
  const studentId = student?.id ?? (await db
    .insert(students)
    .values({ userId: user.id, nim: opts.nim, gender: opts.gender ?? 'l', ...paymentOf(opts) })
    .returning({ id: students.id }))[0].id
  const [profile] = await db
    .insert(studentProfiles)
    .values({
      studentId,
      jurusanId: cohort?.jurusanId ?? (await jurusanId(opts.jurusan!)),
      level: cohort?.level ?? opts.level!,
      intakeYear: opts.intakeYear ?? cohort?.intakeYear ?? 2026,
      angkatan: (opts.intakeYear ?? cohort?.intakeYear ?? 2026) % 100,
      status: opts.status ?? 'in_house',
      statusSince: opts.statusSince,
      alumniStatus: opts.alumniStatus,
      // A Status alumni always has a day, and Landbase and Onboard a workplace (database checks)
      alumniSince: opts.alumniSince ?? (opts.alumniStatus ? '2026-01-01' : undefined),
      workplace: opts.workplace ?? (opts.alumniStatus === 'landbase' || opts.alumniStatus === 'on_board' ? 'Hotel A' : undefined),
    })
    .returning({ id: studentProfiles.id })
  if (opts.cohortId) await db.insert(cohortMemberships).values({ studentProfileId: profile.id, cohortId: opts.cohortId })
  if (opts.status === 'training' && opts.ojtPartnerId && opts.supervisorId) {
    await insertMagang(db, { profileId: profile.id, supervisorId: opts.supervisorId, partnerId: opts.ojtPartnerId, startedOn: opts.statusSince ?? null })
  }
  return { userId: user.id, studentId, profileId: profile.id, email: user.email, password: user.password }
}

export async function makeTerm(opts: { academicYear?: number; kind?: 'ganjil' | 'genap'; isActive?: boolean } = {}): Promise<{ id: string }> {
  const [row] = await db.insert(terms).values({ academicYear: opts.academicYear ?? 2027, kind: opts.kind ?? 'ganjil', isActive: opts.isActive ?? false }).returning({ id: terms.id })
  return row
}

export async function makePackage(opts: { jurusan?: string; level?: Level; semester: number; courseIds: string[] }): Promise<{ id: string }> {
  const [row] = await db.insert(curriculumPackages).values({ jurusanId: await jurusanId(opts.jurusan ?? 'FBS'), level: opts.level ?? 'd2', semester: opts.semester }).returning({ id: curriculumPackages.id })
  if (opts.courseIds.length) await db.insert(curriculumPackageCourses).values(opts.courseIds.map((courseId) => ({ packageId: row.id, courseId })))
  return row
}

export const makeDosen = (opts: { name?: string; isActive?: boolean } = {}): ReturnType<typeof createUser> => createUser({ ...opts, roles: ['dosen'] })
