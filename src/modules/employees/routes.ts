import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Email, Name, Phone } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { EMPLOYEE_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { EMPLOYEE_COLUMNS, EmployeeSummary, createEmployee, importEmployees, listEmployees, updateEmployee } from './service.ts'

const common = { tags: ['employees'], security, middleware: allow('admin_sistem') }
const Nip = z.string().trim().max(50)
const Position = z.string().trim().max(200)

const listRoute = createRoute({
  ...common,
  method: 'get',
  path: '/',
  request: { query: PaginationQuery.extend({ search: z.string().max(200).optional(), role: z.enum(EMPLOYEE_ROLES).optional() }) },
  responses: { 200: { content: json(pageSchema(EmployeeSummary).openapi('EmployeePage')), description: 'Daftar pegawai' }, ...authErrors, 422: errors('Data tidak valid') },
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
      })),
      required: true,
    },
  },
  responses: {
    201: { content: json(z.object({ employee: EmployeeSummary, temporaryPassword: z.string() })), description: 'Pegawai dibuat; kata sandi sementara hanya tampil sekali' },
    ...authErrors,
    409: errors('NIP atau email sudah digunakan'),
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
  .openapi(listRoute, async (c) => c.json(await listEmployees(c.req.valid('query')), 200))
  .openapi(createEmployeeRoute, async (c) => c.json(await createEmployee(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateEmployee(c.req.valid('param').userId, c.req.valid('json'), actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'employees',
    middleware: allow('admin_sistem'),
    columns: EMPLOYEE_COLUMNS,
    templateFilename: 'template-pegawai.xlsx',
    returns: 'accounts',
    run: importEmployees,
  }))
