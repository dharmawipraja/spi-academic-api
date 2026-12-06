import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Name, NameIndonesian } from '../../lib/fields.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { Jurusan, createJurusan, deleteJurusan, listJurusan, updateJurusan } from './service.ts'

const common = { tags: ['jurusan'], security }
const Code = z.string().trim().toUpperCase().regex(/^[A-Z]{2,5}$/, 'Kode jurusan 2-5 huruf')

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: { query: PaginationQuery },
  responses: { 200: { content: json(pageSchema(Jurusan).openapi('JurusanPage')), description: 'Daftar jurusan' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createJurusanRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: { body: { content: json(z.object({ code: Code, name: Name, nameIndonesian: NameIndonesian })), required: true } },
  responses: { 201: { content: json(Jurusan), description: 'Jurusan dibuat' }, ...authErrors, 409: errors('Kode jurusan sudah digunakan'), 422: errors('Data tidak valid') },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(z.object({ code: Code.optional(), name: Name.optional(), nameIndonesian: NameIndonesian })), required: true } },
  responses: {
    200: { content: json(Jurusan), description: 'Jurusan diperbarui' },
    ...authErrors,
    404: errors('Jurusan tidak ditemukan'),
    409: errors('Kode jurusan sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const deleteRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    204: { description: 'Jurusan dihapus' },
    ...authErrors,
    404: errors('Jurusan tidak ditemukan'),
    409: errors('Jurusan masih dipakai'),
    422: errors('Data tidak valid'),
  },
})

export const jurusanRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listJurusan(c.req.valid('query')), 200))
  .openapi(createJurusanRoute, async (c) => c.json(await createJurusan(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateJurusan(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(deleteRoute, async (c) => {
    await deleteJurusan(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
