import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { Room, createRoom, deleteRoom, listRooms, updateRoom } from './service.ts'

const common = { tags: ['rooms'], security }
const Name = z.string().trim().min(1, 'Nama ruang wajib diisi').max(50, 'Nama ruang paling panjang 50 karakter')
const Body = z.object({ name: Name })
// Ganti nama, Nonaktifkan or Aktifkan lagi: what is sent changes, the rest stays
const Patch = z.object({ name: Name.optional(), isActive: z.boolean().optional() }).refine((b) => b.name !== undefined || b.isActive !== undefined, 'Tidak ada yang diubah')

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  // active=1: only rooms still in use, for the pickers
  request: { query: PaginationQuery.extend({ active: z.enum(['1']).optional() }) },
  responses: { 200: { content: json(pageSchema(Room).openapi('RoomPage')), description: 'Daftar ruang, urut nama; dengan active=1 hanya yang masih dipakai' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createRoomRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: { body: { content: json(Body), required: true } },
  responses: { 201: { content: json(Room), description: 'Ruang dibuat' }, ...authErrors, 409: errors('Nama ruang sudah ada (ROOM_NAME_TAKEN)'), 422: errors('Data tidak valid') },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(Patch), required: true } },
  responses: { 200: { content: json(Room), description: 'Ruang diganti namanya (di semua jadwal juga), dinonaktifkan atau diaktifkan lagi' }, ...authErrors, 404: errors('Ruang tidak ditemukan'), 409: errors('Nama ruang sudah ada (ROOM_NAME_TAKEN)'), 422: errors('Data tidak valid') },
})

const deleteRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: { 204: { description: 'Ruang dihapus' }, ...authErrors, 404: errors('Ruang tidak ditemukan'), 409: errors('Ruang masih dipakai jadwal (ROOM_IN_USE)'), 422: errors('Data tidak valid') },
})

export const roomRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listRooms(c.req.valid('query')), 200))
  .openapi(createRoomRoute, async (c) => c.json(await createRoom(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateRoom(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(deleteRoute, async (c) => {
    await deleteRoom(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
