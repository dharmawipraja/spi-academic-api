import { createRoute } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { authErrors, json, security } from '../../lib/openapi.ts'
import { allow } from '../auth/middleware.ts'
import { Overview, getOverview } from './service.ts'

const overviewRoute = createRoute({
  tags: ['overview'],
  security,
  middleware: allow('pimpinan'),
  method: 'get',
  path: '/',
  responses: { 200: { content: json(Overview), description: 'Ringkasan untuk Pimpinan: mahasiswa, angkatan dan perkuliahan semester aktif' }, ...authErrors },
})

export const overviewRoutes = createRouter().openapi(overviewRoute, async (c) => c.json(await getOverview(), 200))
