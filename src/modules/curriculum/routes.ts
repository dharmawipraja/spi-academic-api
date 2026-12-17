import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { LEVELS, STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { CURRICULUM_COLUMNS, CurriculumPackage, exportPackages, importPackages, listPackages, savePackage } from './service.ts'

const common = { tags: ['curriculum-packages'], security }

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: { query: PaginationQuery.extend({ jurusanId: z.uuid().optional(), level: z.enum(LEVELS).optional() }) },
  responses: { 200: { content: json(pageSchema(CurriculumPackage).openapi('CurriculumPackagePage')), description: 'Daftar kurikulum' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Staf Akademik only, though the other staff roles read the board
const exportRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/export',
  request: { query: z.object({ jurusanId: z.uuid().optional(), level: z.enum(LEVELS).optional() }) },
  responses: { 200: { content: xlsxContent, description: 'Excel kurikulum, satu baris per mata kuliah, sesuai filter jurusan dan program; dinamai kurikulum[-<jurusan>][-<program>].xlsx' }, ...authErrors, 422: errors('Data tidak valid') },
})

const saveRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'put',
  path: '/{jurusanId}/{level}/{semester}',
  request: {
    params: z.object({ jurusanId: z.uuid(), level: z.enum(LEVELS), semester: z.coerce.number().int().min(1) }),
    body: {
      content: json(z.object({
        courseIds: z.array(z.uuid()).max(200).refine((ids) => new Set(ids).size === ids.length, 'Mata kuliah tidak boleh ganda'),
        // The mata kuliah the board showed for this semester; when the semester's differ (in any order), 409
        // KURIKULUM_BERUBAH and nothing is saved (SAK-40). Left out: no check
        before: z.array(z.uuid()).max(200).optional(),
      })),
      required: true,
    },
  },
  responses: {
    200: { content: json(CurriculumPackage), description: 'Kurikulum disimpan' },
    ...authErrors,
    400: errors('Semester melebihi jumlah semester program'),
    404: errors('Jurusan atau mata kuliah tidak ditemukan'),
    409: errors('Mata kuliah yang dikeluarkan masih punya kelas kuliah di semester yang belum ditutup (KURIKULUM_DIPAKAI), atau kurikulum semester ini baru diubah orang lain sejak daftar `before` dimuat (KURIKULUM_BERUBAH)'),
    422: errors('Data tidak valid'),
  },
})

export const curriculumRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listPackages(c.req.valid('query')), 200))
  .openapi(exportRoute, async (c) => {
    const { file, filename } = await exportPackages(c.req.valid('query'))
    return xlsxResponse(c, file, filename) as never
  })
  .openapi(saveRoute, async (c) => c.json(await savePackage({ ...c.req.valid('param'), ...c.req.valid('json') }, actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'curriculum-packages',
    middleware: allow('staf_akademik'),
    columns: CURRICULUM_COLUMNS,
    templateFilename: 'template-kurikulum.xlsx',
    returns: 'summary',
    run: importPackages,
  }))
