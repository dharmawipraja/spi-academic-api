import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Email, Name, Nim, Phone } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { PaginationQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { termKindEnum } from '../terms/schema.ts'
import { genderEnum, studentStatusEnum } from './schema.ts'
import { BulkStatusBody, BulkStatusPreview, BulkStatusResult, applyBulkStatus, previewBulkStatus } from './bulk.ts'
import { StudentFilterQuery } from './filter.ts'
import { SortDir, StudentPage, StudentSort, exportStudents, listStudents } from './list.ts'
import { STUDENT_COLUMNS, StudentSummary, createStudent, importStudents, updateStudent } from './service.ts'

const common = { tags: ['students'], security }
const Status = z.enum(studentStatusEnum.enumValues)

const Sorting = { sort: StudentSort.optional(), dir: SortDir.optional() }

const listRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/',
  request: {
    query: StudentFilterQuery.extend({ ...Sorting, page: PaginationQuery.shape.page, pageSize: z.coerce.number().int().min(1).max(100).default(50) }),
  },
  responses: { 200: { content: json(StudentPage), description: 'Daftar mahasiswa dengan jumlah per filter dan total' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Registered before /{id}
const exportRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/export',
  request: { query: StudentFilterQuery.extend(Sorting) },
  responses: { 200: { content: xlsxContent, description: 'Excel berisi semua mahasiswa yang cocok dengan pencarian dan filter' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Both registered before /{id}
const bulkPreviewRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/bulk-status/preview',
  request: { body: { content: json(BulkStatusBody), required: true } },
  responses: { 200: { content: json(BulkStatusPreview), description: 'Berapa mahasiswa yang akan berubah, per status sekarang' }, ...authErrors, 422: errors('Data tidak valid') },
})

const bulkApplyRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/bulk-status',
  request: { body: { content: json(BulkStatusBody), required: true } },
  responses: {
    200: { content: json(BulkStatusResult), description: 'Status mahasiswa diubah' },
    ...authErrors,
    409: errors('Ada mahasiswa yang sudah punya data lain yang berstatus In house, Training atau Cuti; details.nims berisi NIM-nya dan tidak ada yang diubah'),
    422: errors('Data tidak valid'),
  },
})

const Fields = {
  nim: Nim,
  name: Name,
  gender: z.enum(genderEnum.enumValues),
  intakeYear: z.number().int().min(2000).max(2100),
  intakeTerm: z.enum(termKindEnum.enumValues),
  level: z.enum(LEVELS),
  jurusanId: z.uuid(),
  status: Status,
  outstandingBalance: z.number().int().min(0).max(1_000_000_000_000),
  email: Email.nullable(),
  phone: Phone.nullable(),
  cohortId: z.uuid().nullable(),
  ojtPlace: z.string().max(200).nullable(),
  supervisorId: z.uuid().nullable(),
}

const createStudentRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: {
    body: {
      content: json(z.object({
        ...Fields,
        status: Status.optional(),
        outstandingBalance: Fields.outstandingBalance.optional(),
        email: Fields.email.optional(),
        phone: Fields.phone.optional(),
        cohortId: Fields.cohortId.optional(),
        ojtPlace: Fields.ojtPlace.optional(),
        supervisorId: Fields.supervisorId.optional(),
      })),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Mahasiswa dibuat' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, atau dosen pembimbing bukan dosen aktif'),
    ...authErrors,
    404: errors('Jurusan atau kelas tidak ditemukan'),
    409: errors('NIM atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: {
    params: IdParam,
    body: { content: json(z.object(Fields).partial()), required: true },
  },
  responses: {
    200: { content: json(StudentSummary), description: 'Mahasiswa diperbarui' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, atau dosen pembimbing bukan dosen aktif'),
    ...authErrors,
    404: errors('Mahasiswa, jurusan atau kelas tidak ditemukan'),
    409: errors('NIM atau email sudah digunakan, atau mahasiswa ini sudah punya data lain yang berstatus In house, Training atau Cuti'),
    422: errors('Data tidak valid'),
  },
})

export const studentRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listStudents(c.req.valid('query')), 200))
  .openapi(exportRoute, async (c) => xlsxResponse(c, await exportStudents(c.req.valid('query')), 'database-mahasiswa.xlsx') as never)
  .openapi(bulkPreviewRoute, async (c) => c.json(await previewBulkStatus(c.req.valid('json')), 200))
  .openapi(bulkApplyRoute, async (c) => c.json(await applyBulkStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(createStudentRoute, async (c) => c.json(await createStudent(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'students',
    middleware: allow('staf_akademik'),
    columns: STUDENT_COLUMNS,
    templateFilename: 'template-mahasiswa.xlsx',
    returns: 'summary',
    run: importStudents,
  }))
