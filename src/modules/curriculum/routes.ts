import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { LEVELS, STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { CURRICULUM_COLUMNS, CurriculumPackage, importPackages, listPackages, savePackage } from './service.ts'

const common = { tags: ['curriculum-packages'], security }

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: { query: PaginationQuery.extend({ jurusanId: z.uuid().optional(), level: z.enum(LEVELS).optional() }) },
  responses: { 200: { content: json(pageSchema(CurriculumPackage).openapi('CurriculumPackagePage')), description: 'Daftar paket kurikulum' }, ...authErrors, 422: errors('Data tidak valid') },
})

const saveRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'put',
  path: '/{jurusanId}/{level}/{semester}',
  request: {
    params: z.object({ jurusanId: z.uuid(), level: z.enum(LEVELS), semester: z.coerce.number().int().min(1) }),
    body: { content: json(z.object({ courseIds: z.array(z.uuid()).refine((ids) => new Set(ids).size === ids.length, 'Mata kuliah tidak boleh ganda') })), required: true },
  },
  responses: {
    200: { content: json(CurriculumPackage), description: 'Paket kurikulum disimpan' },
    ...authErrors,
    400: errors('Semester melebihi jumlah semester jenjang'),
    404: errors('Jurusan atau mata kuliah tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const curriculumRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listPackages(c.req.valid('query')), 200))
  .openapi(saveRoute, async (c) => c.json(await savePackage({ ...c.req.valid('param'), ...c.req.valid('json') }, actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'curriculum-packages',
    middleware: allow('staf_akademik'),
    columns: CURRICULUM_COLUMNS,
    templateFilename: 'template-kurikulum.xlsx',
    returns: 'summary',
    run: importPackages,
  }))
