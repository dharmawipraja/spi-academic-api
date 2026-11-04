import { randomUUID } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { eq } from 'drizzle-orm'
import ExcelJS from 'exceljs'
import { db } from '../src/db/client.ts'
import { DEFAULT_COURSE_WEIGHTS, courses } from '../src/modules/courses/schema.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { jurusan } from '../src/modules/jurusan/schema.ts'
import { hashPassword } from '../src/lib/passwords.ts'
import { userRoles, users } from '../src/modules/auth/schema.ts'
import type { AppEnv, Level, Role } from '../src/types.ts'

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
