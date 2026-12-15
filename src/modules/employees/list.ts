import { and, asc, count, eq, exists, ilike, inArray, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { many } from '../../lib/fields.ts'
import { FacetCount } from '../../lib/pagination.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import type { Actor, EmployeeRole, Role } from '../../types.ts'
import { recordDownload } from '../audit/service.ts'
import { userRoles, users } from '../auth/schema.ts'
import { courses } from '../courses/schema.ts'
import { employeeCourses, employeeProfiles } from './schema.ts'
import { EmployeeSummary, ROLE_LABELS, hasEmployeeRole, isAdmin, summaries } from './service.ts'
import { firstRow } from '../../lib/rows.ts'

const STATUSES = ['aktif', 'nonaktif'] as const

export const EmployeeFilterQuery = z.object({
  search: z.string().max(200).optional(),
  role: many(z.enum(EMPLOYEE_ROLES)),
  status: many(z.enum(STATUSES)),
})
export const EmployeeSort = z.enum(['name', 'employeeNumber', 'position', 'email', 'status'])
type EmployeeSort = z.infer<typeof EmployeeSort>

export const EmployeePage = z.object({
  items: z.array(EmployeeSummary),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int(),
  facets: z.object({ role: z.array(FacetCount), status: z.array(FacetCount) }),
}).openapi('EmployeePage')
type EmployeePage = z.infer<typeof EmployeePage>

// dosenOnly: Staf Akademik without Admin Sistem sees dosen only, whatever the filters say
type Filter = { search?: string; role?: EmployeeRole[]; status?: (typeof STATUSES)[number][]; dosenOnly?: boolean }
type Sorting = { sort?: EmployeeSort; dir?: 'asc' | 'desc' }
type FacetKey = 'role' | 'status'

const statusOf = sql<string>`case when ${users.isActive} then 'aktif' else 'nonaktif' end`

/** Search and filters are ANDed, a filter's options ORed (any of the roles). `except` leaves one filter out, for its own counts. */
function employeeWhere(f: Filter, except?: FacetKey) {
  const term = f.search?.trim() ? `%${f.search.trim().replace(/[\\%_]/g, '\\$&')}%` : undefined
  const role = except === 'role' || !f.role?.length ? undefined : f.role
  const status = except === 'status' || !f.status?.length ? undefined : f.status
  return and(
    hasEmployeeRole(users.id),
    f.dosenOnly ? exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), eq(userRoles.role, 'dosen')))) : undefined,
    term
      ? or(
          ilike(users.name, term),
          ilike(users.email, term),
          ilike(employeeProfiles.employeeNumber, term),
          ilike(employeeProfiles.position, term),
          exists(db.select().from(employeeCourses).innerJoin(courses, eq(courses.id, employeeCourses.courseId)).where(and(eq(employeeCourses.userId, users.id), or(ilike(courses.code, term), ilike(courses.name, term))))),
        )
      : undefined,
    role ? exists(db.select().from(userRoles).where(and(eq(userRoles.userId, users.id), inArray(userRoles.role, role)))) : undefined,
    status ? inArray(statusOf, status) : undefined,
  )
}

const SORT_COLUMNS = {
  name: users.name,
  employeeNumber: employeeProfiles.employeeNumber,
  position: employeeProfiles.position,
  email: users.email,
  status: sql`not ${users.isActive}`, // Aktif first when ascending
}

// Blank NIP, jabatan or email go last either way, so the filled rows lead
const orderBy = ({ sort = 'name', dir = 'asc' }: Sorting) => [
  dir === 'desc' ? sql`${SORT_COLUMNS[sort]} desc nulls last` : sql`${SORT_COLUMNS[sort]} asc nulls last`,
  asc(users.name),
  asc(users.id),
]

const withZeros = (options: readonly string[], rows: { value: string; count: number }[]) =>
  options.map((value) => ({ value, count: rows.find((r) => r.value === value)?.count ?? 0 }))

async function facets(f: Filter): Promise<EmployeePage['facets']> {
  const [byRole, byStatus] = await Promise.all([
    // An employee with two roles counts once under each
    db
      .select({ value: sql<string>`${userRoles.role}::text`, count: sql<number>`count(distinct ${users.id})`.mapWith(Number) })
      .from(users)
      .innerJoin(userRoles, eq(userRoles.userId, users.id))
      .leftJoin(employeeProfiles, eq(employeeProfiles.userId, users.id))
      .where(and(employeeWhere(f, 'role'), inArray(userRoles.role, EMPLOYEE_ROLES)))
      .groupBy(userRoles.role),
    db
      .select({ value: statusOf, count: sql<number>`count(*)`.mapWith(Number) })
      .from(users)
      .leftJoin(employeeProfiles, eq(employeeProfiles.userId, users.id))
      .where(employeeWhere(f, 'status'))
      .groupBy(statusOf),
  ])
  return { role: withZeros(EMPLOYEE_ROLES, byRole), status: withZeros(STATUSES, byStatus) }
}

// The Dosen view has no Peran filter, so a role left in the query (an old bookmark) is dropped rather than emptying the list
const scoped = <T extends Filter>(q: T, viewer: Role[]): T => (isAdmin({ roles: viewer }) ? { ...q, dosenOnly: false } : { ...q, role: undefined, dosenOnly: true })

export async function listEmployees(query: Filter & Sorting & { page: number; pageSize: number }, viewer: Role[]): Promise<EmployeePage> {
  const q = scoped(query, viewer)
  const where = employeeWhere(q)
  const [counted, items, facet] = await Promise.all([
    db.select({ total: count() }).from(users).leftJoin(employeeProfiles, eq(employeeProfiles.userId, users.id)).where(where),
    summaries(where, db, { limit: q.pageSize, offset: (q.page - 1) * q.pageSize }, orderBy(q)),
    facets(q),
  ])
  const { total } = firstRow(counted)
  return { items, page: q.page, pageSize: q.pageSize, total, facets: facet }
}

const EXPORT_COLUMNS: Column[] = [
  { key: 'name', header: 'Nama', example: '' },
  { key: 'employeeNumber', header: 'NIP', example: '', text: true },
  { key: 'position', header: 'Jabatan', example: '' },
  { key: 'courses', header: 'Mata Kuliah', example: '' },
  { key: 'roles', header: 'Peran', example: '' },
  { key: 'email', header: 'Email', example: '' },
  { key: 'phone', header: 'No HP', example: '', text: true },
  { key: 'status', header: 'Status', example: '' },
]

export async function exportEmployees(query: Filter & Sorting, actor: Actor, viewer: Role[]): Promise<Uint8Array> {
  const q = scoped(query, viewer)
  const rows = await summaries(employeeWhere(q), db, undefined, orderBy(q))
  // The filter as asked; the actor's role already says whether the view was dosen only
  const { sort: _sort, dir: _dir, ...filter } = query
  const file = await writeSheet(EXPORT_COLUMNS, rows.map((e) => ({
    name: e.name,
    employeeNumber: e.employeeNumber ?? '',
    position: e.position ?? '',
    courses: e.courses.map((c) => c.code).join(', '),
    roles: e.roles.map((r) => ROLE_LABELS[r]).join(', '),
    email: e.email ?? '',
    phone: e.phone ?? '',
    status: e.isActive ? 'Aktif' : 'Nonaktif',
  })))
  await recordDownload({ actorId: actor.id, action: 'employee.exported', entityType: 'employee', after: { count: rows.length, filter }, ip: actor.ip })
  return file
}
