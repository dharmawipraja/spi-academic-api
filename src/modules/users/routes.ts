import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Email, Name } from '../../lib/fields.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { EMPLOYEE_ROLES, ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { EMAIL_STATUSES } from './account-email.ts'
import { USER_SORTS, UserSummary, createUserAccount, listUsers, resetUserPassword, setUserRoles, updateUser } from './service.ts'

const common = { tags: ['users'], security }
const Role = z.enum(ROLES)
const Roles = z.array(Role).min(1)

const listRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem'),
  method: 'get',
  path: '/',
  request: {
    query: PaginationQuery.extend({
      search: z.string().max(200).optional(),
      role: Role.optional(),
      isActive: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
      ...sortQuery(USER_SORTS),
    }),
  },
  responses: { 200: { content: json(pageSchema(UserSummary).openapi('UserPage')), description: 'Daftar pengguna' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createUserRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem'),
  method: 'post',
  path: '/',
  request: {
    // Pegawai roles only: a student account is made on the Mahasiswa page, with its student data (SAK-86)
    body: { content: json(z.object({ name: Name, email: Email, roles: z.array(z.enum(EMPLOYEE_ROLES)).min(1) })), required: true },
  },
  responses: {
    201: { content: json(z.object({ user: UserSummary, temporaryPassword: z.string() })), description: 'Pengguna dibuat; kata sandi sementara hanya tampil sekali' },
    ...authErrors,
    409: errors('Email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem'),
  method: 'patch',
  path: '/{id}',
  request: {
    params: IdParam,
    body: { content: json(z.object({ name: Name.optional(), email: Email.optional(), isActive: z.boolean().optional() })), required: true },
  },
  responses: {
    200: { content: json(UserSummary), description: 'Pengguna diperbarui' },
    400: errors('Tidak dapat menonaktifkan akun sendiri'),
    ...authErrors,
    404: errors('Pengguna tidak ditemukan'),
    409: errors('Email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const rolesRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem'),
  method: 'put',
  path: '/{id}/roles',
  request: { params: IdParam, body: { content: json(z.object({ roles: Roles })), required: true } },
  responses: {
    200: { content: json(UserSummary), description: 'Peran diperbarui' },
    400: errors('Tidak dapat mencabut peran Admin Sistem dari akun sendiri'),
    ...authErrors,
    404: errors('Pengguna tidak ditemukan'),
    422: errors('Data tidak valid, atau peran Mahasiswa atau Calon Mahasiswa yang baru (STUDENT_ROLE_ELSEWHERE): diberikan lewat halaman Mahasiswa'),
  },
})

const resetRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem'),
  method: 'post',
  path: '/{id}/reset-password',
  request: {
    params: IdParam,
    // Optional, and no email unless asked: a web release from before the choice sends no body
    body: { content: json(z.object({ sendEmail: z.boolean().default(false) })), required: false },
  },
  responses: {
    200: {
      content: json(z.object({ temporaryPassword: z.string(), emailStatus: z.enum(EMAIL_STATUSES) }).openapi('PasswordReset')),
      description: 'Kata sandi sementara, hanya tampil sekali. emailStatus: sent, failed (kata sandi tetap direset), not_configured (Gmail belum diatur), atau not_requested',
    },
    400: errors('Tidak dapat mereset akun sendiri'),
    ...authErrors,
    404: errors('Pengguna tidak ditemukan'),
    409: errors('Akun mahasiswa: kata sandinya hanya dikirim ke email lewat Aktifkan akun login (STUDENT_PASSWORD_BY_EMAIL), atau sendEmail untuk akun tanpa email (NO_EMAIL)'),
    422: errors('Data tidak valid'),
  },
})

export const userRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listUsers(c.req.valid('query')), 200))
  .openapi(createUserRoute, async (c) => c.json(await createUserAccount(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateUser(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(rolesRoute, async (c) => c.json(await setUserRoles(c.req.valid('param').id, c.req.valid('json').roles, actorOf(c)), 200))
  .openapi(resetRoute, async (c) => c.json(await resetUserPassword(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
