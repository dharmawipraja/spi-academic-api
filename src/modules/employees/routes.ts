import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { EMAIL_STATUSES } from '../users/account-email.ts'
import { Email, Name, Phone } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { PaginationQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { EmployeeFilterQuery, EmployeePage, EmployeeSort, exportEmployees, listEmployees } from './list.ts'
import { EMPLOYEE_COLUMNS, EmployeeSummary, createEmployee, importEmployees, setEmployeeCourses, setEmployeeStatus, updateEmployee } from './service.ts'

// Staf Akademik may look employees up and download them; only Admin Sistem creates, edits or imports, since that hands out logins and roles
const common = { tags: ['employees'], security, middleware: allow('admin_sistem') }
// Staf Akademik also sets a dosen's mata kuliah and status; the service keeps them to dosen
const lookup = { ...common, middleware: allow('admin_sistem', 'staf_akademik') }
const Sorting = { sort: EmployeeSort.optional(), dir: z.enum(['asc', 'desc']).optional() }
const Nip = z.string().trim().max(50)
const Position = z.string().trim().max(200)
const CourseIds = z.array(z.uuid()).max(200)

const listRoute = createRoute({
  ...lookup,
  method: 'get',
  path: '/',
  request: { query: EmployeeFilterQuery.extend({ ...Sorting, page: PaginationQuery.shape.page, pageSize: z.coerce.number().int().min(1).max(100).default(50) }) },
  responses: { 200: { content: json(EmployeePage), description: 'Daftar pegawai dengan jumlah per filter' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Registered before /{userId}
const exportRoute = createRoute({
  ...lookup,
  method: 'get',
  path: '/export',
  request: { query: EmployeeFilterQuery.extend(Sorting) },
  responses: { 200: { content: xlsxContent, description: 'Excel berisi semua pegawai yang cocok dengan pencarian dan filter' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createEmployeeRoute = createRoute({
  ...common,
  method: 'post',
  path: '/',
  request: {
    body: {
      content: json(z.object({
        name: Name,
        email: Email,
        phone: Phone.nullable().optional(),
        employeeNumber: Nip.nullable().optional(),
        position: Position.nullable().optional(),
        roles: z.array(z.enum(EMPLOYEE_ROLES)).min(1),
        // Only with the Dosen role
        courseIds: CourseIds.optional(),
        // Emails the temporary password to the employee's own address, through SPI's Gmail
        sendEmail: z.boolean().default(true),
      })),
      required: true,
    },
  },
  responses: {
    201: {
      content: json(z.object({ employee: EmployeeSummary, temporaryPassword: z.string(), emailStatus: z.enum(EMAIL_STATUSES) }).openapi('EmployeeCreated')),
      description: 'Pegawai dibuat; kata sandi sementara hanya tampil sekali. emailStatus: sent, failed (akun tetap dibuat), not_configured (Gmail belum diatur), atau not_requested',
    },
    ...authErrors,
    400: errors('Mata kuliah hanya untuk pegawai dengan peran Dosen'),
    409: errors('NIP atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const coursesRoute = createRoute({
  ...lookup,
  method: 'put',
  path: '/{userId}/courses',
  request: { params: z.object({ userId: z.uuid() }), body: { content: json(z.object({ courseIds: CourseIds })), required: true } },
  responses: {
    200: { content: json(EmployeeSummary), description: 'Mata kuliah dosen diganti' },
    400: errors('Pegawai ini bukan dosen'),
    ...authErrors,
    404: errors('Pegawai tidak ditemukan'),
    422: errors('Data tidak valid, atau ada mata kuliah yang tidak ditemukan'),
  },
})

const statusRoute = createRoute({
  ...lookup,
  method: 'patch',
  path: '/{userId}/status',
  request: { params: z.object({ userId: z.uuid() }), body: { content: json(z.object({ isActive: z.boolean() })), required: true } },
  responses: {
    200: { content: json(EmployeeSummary), description: 'Status akun diubah' },
    400: errors('Tidak dapat menonaktifkan akun sendiri'),
    ...authErrors,
    // 403 also when Staf Akademik targets an account with a role other than Dosen (STATUS_ADMIN_ONLY)
    404: errors('Pegawai tidak ditemukan'),
    409: errors('Dosen masih mengajar atau membimbing (STILL_TEACHING, STILL_SUPERVISING)'),
    422: errors('Data tidak valid'),
  },
})

const updateRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/{userId}',
  request: {
    params: z.object({ userId: z.uuid() }),
    body: {
      content: json(z.object({
        name: Name.optional(),
        email: Email.optional(),
        phone: Phone.nullable().optional(),
        employeeNumber: Nip.nullable().optional(),
        position: Position.nullable().optional(),
      })),
      required: true,
    },
  },
  responses: {
    200: { content: json(EmployeeSummary), description: 'Pegawai diperbarui' },
    ...authErrors,
    404: errors('Pegawai tidak ditemukan'),
    409: errors('NIP atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

export const employeeRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listEmployees(c.req.valid('query'), c.get('user').roles), 200))
  .openapi(exportRoute, async (c) => xlsxResponse(c, await exportEmployees(c.req.valid('query'), actorOf(c), c.get('user').roles), 'database-pegawai.xlsx') as never)
  .openapi(createEmployeeRoute, async (c) => c.json(await createEmployee(c.req.valid('json'), actorOf(c)), 201))
  .openapi(coursesRoute, async (c) => c.json(await setEmployeeCourses(c.req.valid('param').userId, c.req.valid('json').courseIds, { ...actorOf(c), roles: c.get('user').roles }), 200))
  .openapi(statusRoute, async (c) => c.json(await setEmployeeStatus(c.req.valid('param').userId, c.req.valid('json').isActive, { ...actorOf(c), roles: c.get('user').roles }), 200))
  .openapi(updateRoute, async (c) => c.json(await updateEmployee(c.req.valid('param').userId, c.req.valid('json'), actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'employees',
    middleware: allow('admin_sistem'),
    columns: EMPLOYEE_COLUMNS,
    templateFilename: 'template-pegawai.xlsx',
    returns: 'accounts',
    run: importEmployees,
  }))
