import type { Context } from 'hono'
import { createRoute, z } from '@hono/zod-openapi'
import { ErrorSchema, createRouter } from '../../lib/errors.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { clientIp } from '../../lib/request.ts'
import { ROLES } from '../../types.ts'
import type { AppEnv } from '../../types.ts'
import { requireAuth, requireRole } from '../auth/middleware.ts'
import { UserSummary, createUserAccount, listUsers, resetUserPassword, setUserRoles, updateUser } from './service.ts'

const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })
const security = [{ cookieAuth: [] }]
const common = { tags: ['users'], security }
const authErrors = { 401: errors('Belum masuk'), 403: errors('Tidak memiliki akses') }
const Id = z.object({ id: z.uuid() })
const Role = z.enum(ROLES)
// Trim first: admins paste emails with stray spaces
const Email = z.string().trim().max(200).pipe(z.email())
const Roles = z.array(Role).min(1)
const TempPassword = z.object({ temporaryPassword: z.string() })

const listRoute = createRoute({
  ...common,
  middleware: [...requireAuth, requireRole('admin_sistem')] as const,
  method: 'get',
  path: '/',
  request: {
    query: PaginationQuery.extend({
      search: z.string().max(200).optional(),
      role: Role.optional(),
      isActive: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
    }),
  },
  responses: { 200: { content: json(pageSchema(UserSummary).openapi('UserPage')), description: 'Daftar pengguna' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createUserRoute = createRoute({
  ...common,
  middleware: [...requireAuth, requireRole('admin_sistem')] as const,
  method: 'post',
  path: '/',
  request: {
    body: { content: json(z.object({ name: z.string().trim().min(1).max(200), email: Email, roles: Roles })), required: true },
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
  middleware: [...requireAuth, requireRole('admin_sistem')] as const,
  method: 'patch',
  path: '/{id}',
  request: {
    params: Id,
    body: { content: json(z.object({ name: z.string().trim().min(1).max(200).optional(), email: Email.optional(), isActive: z.boolean().optional() })), required: true },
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
  middleware: [...requireAuth, requireRole('admin_sistem')] as const,
  method: 'put',
  path: '/{id}/roles',
  request: { params: Id, body: { content: json(z.object({ roles: Roles })), required: true } },
  responses: {
    200: { content: json(UserSummary), description: 'Peran diperbarui' },
    400: errors('Tidak dapat mencabut peran Admin Sistem dari akun sendiri'),
    ...authErrors,
    404: errors('Pengguna tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const resetRoute = createRoute({
  ...common,
  middleware: [...requireAuth, requireRole('admin_sistem')] as const,
  method: 'post',
  path: '/{id}/reset-password',
  request: { params: Id },
  responses: {
    200: { content: json(TempPassword), description: 'Kata sandi sementara, hanya tampil sekali' },
    400: errors('Tidak dapat mereset akun sendiri'),
    ...authErrors,
    404: errors('Pengguna tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const userRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listUsers(c.req.valid('query')), 200))
  .openapi(createUserRoute, async (c) => c.json(await createUserAccount(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateUser(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(rolesRoute, async (c) => c.json(await setUserRoles(c.req.valid('param').id, c.req.valid('json').roles, actorOf(c)), 200))
  .openapi(resetRoute, async (c) => c.json(await resetUserPassword(c.req.valid('param').id, actorOf(c)), 200))

const actorOf = (c: Context<AppEnv>) => ({ id: c.get('user').id, ip: clientIp(c) })
