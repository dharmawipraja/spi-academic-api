import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Nim } from '../../lib/fields.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { allow } from '../auth/middleware.ts'
import { KasirLookup, lookupKasir } from './service.ts'

const lookupRoute = createRoute({
  tags: ['kasir'],
  security,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/',
  request: { query: z.object({ nim: Nim }) },
  responses: { 200: { content: json(KasirLookup), description: 'Akun mahasiswa di kasir, tidak ada di kasir, atau kasir tidak bisa dihubungi' }, ...authErrors, 422: errors('Data tidak valid') },
})

export const kasirRoutes = createRouter().openapi(lookupRoute, async (c) => c.json(await lookupKasir(c.req.valid('query').nim), 200))
