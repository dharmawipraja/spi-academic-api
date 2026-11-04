import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { Term, activateTerm, createTerm, deleteTerm, listTerms } from './service.ts'

const common = { tags: ['terms'], security }

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  responses: { 200: { content: json(z.object({ items: z.array(Term) }).openapi('TermList')), description: 'Semester, terbaru lebih dulu' }, ...authErrors },
})

const createTermRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: { body: { content: json(z.object({ academicYear: z.number().int().min(2000).max(2100), kind: z.enum(['ganjil', 'genap']) })), required: true } },
  responses: { 201: { content: json(Term), description: 'Semester dibuat' }, ...authErrors, 409: errors('Semester ini sudah ada'), 422: errors('Data tidak valid') },
})

const activateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/activate',
  request: { params: IdParam },
  responses: { 200: { content: json(Term), description: 'Semester diaktifkan' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 422: errors('Data tidak valid') },
})

const deleteRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    204: { description: 'Semester dihapus' },
    400: errors('Semester aktif tidak dapat dihapus'),
    ...authErrors,
    404: errors('Semester tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const termRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listTerms(), 200))
  .openapi(createTermRoute, async (c) => c.json(await createTerm(c.req.valid('json'), actorOf(c)), 201))
  .openapi(activateRoute, async (c) => c.json(await activateTerm(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(deleteRoute, async (c) => {
    await deleteTerm(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
