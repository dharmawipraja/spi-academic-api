import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { INTAKE_WAVES, LEVELS, STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { COHORT_COLUMNS, Cohort, createCohort, deleteCohort, importCohorts, listCohorts, updateCohort } from './service.ts'

const common = { tags: ['cohorts'], security }
const Label = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,3}$/, 'Kelas harus 1 sampai 3 huruf atau angka')
const Semester = z.number().int().min(1)

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: {
    query: PaginationQuery.extend({ jurusanId: z.uuid().optional(), level: z.enum(LEVELS).optional(), intakeYear: z.coerce.number().int().min(2000).max(2100).optional(), intakeWave: z.enum(INTAKE_WAVES).optional() }),
  },
  responses: { 200: { content: json(pageSchema(Cohort).openapi('CohortPage')), description: 'Daftar kelas' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createCohortRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: {
    body: {
      content: json(z.object({ jurusanId: z.uuid(), level: z.enum(LEVELS), intakeYear: z.number().int().min(2000).max(2100), intakeWave: z.enum(INTAKE_WAVES).optional(), label: Label, currentSemester: Semester })),
      required: true,
    },
  },
  responses: {
    201: { content: json(Cohort), description: 'Kelas dibuat' },
    ...authErrors,
    400: errors('Semester melebihi jumlah semester program'),
    404: errors('Jurusan tidak ditemukan'),
    409: errors('Kelas ini sudah ada'),
    422: errors('Data tidak valid'),
  },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(z.object({ label: Label.optional(), currentSemester: Semester.optional(), intakeWave: z.enum(INTAKE_WAVES).optional() })), required: true } },
  responses: {
    200: { content: json(Cohort), description: 'Kelas diperbarui' },
    ...authErrors,
    400: errors('Semester melebihi jumlah semester program'),
    404: errors('Kelas tidak ditemukan'),
    409: errors('Kelas ini sudah ada (COHORT_EXISTS), sudah punya mata kuliah (COHORT_HAS_CLASSES) atau sudah punya mahasiswa saat mengubah gelombang masuk (COHORT_HAS_STUDENTS)'),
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
    204: { description: 'Kelas dihapus' },
    ...authErrors,
    404: errors('Kelas tidak ditemukan'),
    409: errors('Kelas masih memiliki mahasiswa atau mata kuliah'),
    422: errors('Data tidak valid'),
  },
})

export const cohortRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listCohorts(c.req.valid('query')), 200))
  .openapi(createCohortRoute, async (c) => c.json(await createCohort(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateCohort(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(deleteRoute, async (c) => {
    await deleteCohort(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
  .route('/', importRoutes({
    tag: 'cohorts',
    middleware: allow('staf_akademik'),
    columns: COHORT_COLUMNS,
    templateFilename: 'template-kelas.xlsx',
    returns: 'summary',
    run: importCohorts,
  }))
