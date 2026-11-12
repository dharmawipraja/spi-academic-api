import { and, asc, count, eq, exists, ilike, inArray, or, sql } from 'drizzle-orm'
import { z } from '@hono/zod-openapi'
import { db } from '../../db/client.ts'
import { many } from '../../lib/fields.ts'
import { FacetCount } from '../../lib/pagination.ts'
import { writeSheet } from '../../lib/spreadsheet.ts'
import type { Column } from '../../lib/spreadsheet.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import type { Actor, EmployeeRole } from '../../types.ts'
import { recordAudit } from '../audit/service.ts'
import { userRoles, users } from '../auth/schema.ts'
import { employeeProfiles } from './schema.ts'
import { EmployeeSummary, ROLE_LABELS, hasEmployeeRole, summaries } from './service.ts'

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

type Filter = { search?: string; role?: EmployeeRole[]; status?: (typeof STATUSES)[number][] }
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
    term ? or(ilike(users.name, term), ilike(users.email, term), ilike(employeeProfiles.employeeNumber, term), ilike(employeeProfiles.position, term)) : undefined,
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

export async function listEmployees(q: Filter & Sorting & { page: number; pageSize: number }): Promise<EmployeePage> {
  const where = employeeWhere(q)
  const [[{ total }], items, facet] = await Promise.all([
    db.select({ total: count() }).from(users).leftJoin(employeeProfiles, eq(employeeProfiles.userId, users.id)).where(where),
    summaries(where, db, { limit: q.pageSize, offset: (q.page - 1) * q.pageSize }, orderBy(q)),
    facets(q),
  ])
  return { items, page: q.page, pageSize: q.pageSize, total, facets: facet }
}

const EXPORT_COLUMNS: Column[] = [
  { key: 'name', header: 'Nama', example: '' },
  { key: 'employeeNumber', header: 'NIP', example: '', text: true },
  { key: 'position', header: 'Jabatan', example: '' },
  { key: 'roles', header: 'Peran', example: '' },
  { key: 'email', header: 'Email', example: '' },
  { key: 'phone', header: 'No HP', example: '', text: true },
  { key: 'status', header: 'Status', example: '' },
]

export async function exportEmployees(q: Filter & Sorting, actor: Actor): Promise<Uint8Array> {
  const rows = await summaries(employeeWhere(q), db, undefined, orderBy(q))
  const { sort: _sort, dir: _dir, ...filter } = q
  await recordAudit({ actorId: actor.id, action: 'employee.exported', entityType: 'employee', after: { count: rows.length, filter }, ip: actor.ip })
  return writeSheet(EXPORT_COLUMNS, rows.map((e) => ({
    name: e.name,
    employeeNumber: e.employeeNumber ?? '',
    position: e.position ?? '',
    roles: e.roles.map((r) => ROLE_LABELS[r]).join(', '),
    email: e.email ?? '',
    phone: e.phone ?? '',
    status: e.isActive ? 'Aktif' : 'Nonaktif',
  })))
}
