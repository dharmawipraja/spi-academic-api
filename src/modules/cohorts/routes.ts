import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { INTAKE_WAVES, STAFF_ROLES } from '../../types.ts'
import { KelasCode } from '../../lib/fields.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { allow } from '../auth/middleware.ts'
import { KelasAbsensi, exportKelasAbsensi, kelasAbsensi } from '../offerings/kelas-absensi.ts'
import { COHORT_COLUMNS, COHORT_SORTS, Cohort, createCohort, deleteCohort, importCohorts, listCohorts, updateCohort } from './service.ts'

const common = { tags: ['cohorts'], security }
const Semester = z.number().int().min(1)

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: {
    query: PaginationQuery.extend({ jurusanId: z.uuid().optional(), intakeYear: z.coerce.number().int().min(2000).max(2100).optional(), intakeWave: z.enum(INTAKE_WAVES).optional(), ...sortQuery(COHORT_SORTS) }),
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
      content: json(z.object({ jurusanId: z.uuid(), intakeYear: z.number().int().min(2000).max(2100), intakeWave: z.enum(INTAKE_WAVES).optional(), label: KelasCode, currentSemester: Semester })),
      required: true,
    },
  },
  responses: {
    201: { content: json(Cohort), description: 'Kelas dibuat' },
    ...authErrors,
    400: errors('Semester melebihi jumlah semester program'),
    404: errors('Jurusan tidak ditemukan'),
    409: errors('Kode kelas sudah dipakai kelas lain (COHORT_EXISTS)'),
    422: errors('Data tidak valid'),
  },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(z.object({ label: KelasCode.optional(), currentSemester: Semester.optional(), intakeWave: z.enum(INTAKE_WAVES).optional() })), required: true } },
  responses: {
    200: { content: json(Cohort), description: 'Kelas diperbarui' },
    ...authErrors,
    400: errors('Semester melebihi jumlah semester program'),
    404: errors('Kelas tidak ditemukan'),
    409: errors('Kode kelas sudah dipakai kelas lain (COHORT_EXISTS), sudah punya mata kuliah (COHORT_HAS_CLASSES) atau sudah punya mahasiswa saat mengubah gelombang masuk (COHORT_HAS_STUDENTS)'),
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

// Rekap absensi of a kelas over its classes of one semester (SAK-13): Staf Akademik's, as the Kelas page is. Pimpinan reads
// each kelas kuliah's own rekap instead (SAK-105)
const RekapQuery = z.object({ termId: z.uuid() })
const rekapErrors = { ...authErrors, 404: errors('Kelas atau semester tidak ditemukan (COHORT_NOT_FOUND, TERM_NOT_FOUND)'), 422: errors('Data tidak valid') }
const rekapRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/{id}/attendance-summary',
  request: { params: IdParam, query: RekapQuery },
  responses: { 200: { content: json(KelasAbsensi), description: 'Rekap absensi kelas: tiap kelas kuliah semester itu yang tidak dibatalkan, dan tiap mahasiswanya dengan rekap absensi per kelas kuliah dan totalnya' }, ...rekapErrors },
})
const rekapExportRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/{id}/attendance-summary/export',
  request: { params: IdParam, query: RekapQuery },
  responses: { 200: { content: xlsxContent, description: 'Excel rekap absensi kelas; dinamai rekap-absensi-<kelas>-<semester>.xlsx' }, ...rekapErrors },
})

export const cohortRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listCohorts(c.req.valid('query')), 200))
  .openapi(createCohortRoute, async (c) => c.json(await createCohort(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateCohort(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(rekapRoute, async (c) => c.json(await kelasAbsensi(c.req.valid('param').id, c.req.valid('query').termId), 200))
  .openapi(rekapExportRoute, async (c) => {
    const { file, filename } = await exportKelasAbsensi(c.req.valid('param').id, c.req.valid('query').termId, actorOf(c))
    return xlsxResponse(c, file, filename) as never
  })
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
