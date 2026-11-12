import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Angkatan, Email, Name, Nik, Nim, Phone } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { PaginationQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { MANUAL_STATUSES, genderEnum } from './schema.ts'
import {
  BulkPlacementBody, BulkPlacementResult, BulkStatusBody, BulkStatusPreview, BulkStatusResult, SupervisedPlacementBody, applyBulkPlacement, applyBulkStatus, previewBulkStatus,
} from './bulk.ts'
import { AlumniStatusBody, AlumniStatusResult, applyAlumniStatus } from './alumni.ts'
import { StudentFilterQuery } from './filter.ts'
import { SortDir, StudentPage, StudentSort, exportStudents, listStudents } from './list.ts'
import { SupervisedStudents, mySupervisedStudents } from './me.ts'
import { STUDENT_COLUMNS, StudentSummary, createStudent, getStudent, importStudents, updateStudent } from './service.ts'

const common = { tags: ['students'], security }
const Status = z.enum(MANUAL_STATUSES)

const Sorting = { sort: StudentSort.optional(), dir: SortDir.optional() }

// Staf Keuangan sees the list to keep the amounts up to date; everything else on students is Staf Akademik's
const listRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik', 'staf_keuangan'),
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

// Registered before /{id}
const alumniStatusRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/alumni-status',
  request: { body: { content: json(AlumniStatusBody), required: true } },
  responses: {
    200: { content: json(AlumniStatusResult), description: 'Status alumni diatur; mahasiswa yang belum Lulus dilewati dan disebut di skipped' },
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

// Registered before /{id}
const bulkPlacementRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/bulk-placement',
  request: { body: { content: json(BulkPlacementBody), required: true } },
  responses: {
    200: { content: json(BulkPlacementResult), description: 'Tempat OJT dan/atau dosen pembimbing diatur; dengan startTraining, mahasiswa In house juga menjadi Training (yang lain dilewati)' },
    400: errors('Dosen pembimbing bukan dosen aktif'),
    ...authErrors,
    404: errors('Mitra (tempat OJT) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const supervisedRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/supervised-students',
  responses: { 200: { content: json(SupervisedStudents), description: 'Mahasiswa bimbingan dosen yang berstatus Training' }, ...authErrors },
})

const supervisedPlacementRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'post',
  path: '/supervised-students/bulk-placement',
  request: { body: { content: json(SupervisedPlacementBody), required: true } },
  responses: {
    200: { content: json(BulkPlacementResult), description: 'Tempat OJT diatur; mahasiswa yang bukan bimbingan dosen ini atau tidak berstatus Training dilewati' },
    ...authErrors,
    404: errors('Mitra (tempat OJT) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const Fields = {
  nim: Nim,
  nik: Nik.nullable(),
  name: Name,
  gender: z.enum(genderEnum.enumValues),
  intakeYear: z.number().int().min(2000).max(2100),
  angkatan: Angkatan.nullable(),
  level: z.enum(LEVELS),
  jurusanId: z.uuid(),
  status: Status,
  // null: belum diisi
  totalFee: z.number().int().min(0).max(1_000_000_000_000).nullable(),
  paidAmount: z.number().int().min(0).max(1_000_000_000_000).nullable(),
  email: Email.nullable(),
  phone: Phone.nullable(),
  cohortId: z.uuid().nullable(),
  ojtPartnerId: z.uuid().nullable(),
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
        nik: Fields.nik.optional(),
        angkatan: Fields.angkatan.optional(),
        status: Status.optional(),
        totalFee: Fields.totalFee.optional(),
        paidAmount: Fields.paidAmount.optional(),
        email: Fields.email.optional(),
        phone: Fields.phone.optional(),
        cohortId: Fields.cohortId.optional(),
        ojtPartnerId: Fields.ojtPartnerId.optional(),
        supervisorId: Fields.supervisorId.optional(),
      })),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Mahasiswa dibuat' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, dosen pembimbing bukan dosen aktif, atau sudah dibayar lebih dari total bayar'),
    ...authErrors,
    404: errors('Jurusan, kelas atau mitra (tempat OJT) tidak ditemukan'),
    409: errors('NIM atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const getRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik', 'staf_keuangan'),
  method: 'get',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    200: { content: json(StudentSummary), description: 'Satu mahasiswa' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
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
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, dosen pembimbing bukan dosen aktif, atau sudah dibayar lebih dari total bayar'),
    ...authErrors,
    404: errors('Mahasiswa, jurusan, kelas atau mitra (tempat OJT) tidak ditemukan'),
    409: errors('NIM atau email sudah digunakan, mahasiswa ini sudah punya data lain yang berstatus In house, Training atau Cuti, atau statusnya sudah Lulus (STATUS_LOCKED)'),
    422: errors('Data tidak valid'),
  },
})

// Only the two amounts: anything else in the body is dropped, so Staf Keuangan can't change other data
const paymentRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik', 'staf_keuangan'),
  method: 'patch',
  path: '/{id}/payment',
  request: {
    params: IdParam,
    body: { content: json(z.object({ totalFee: Fields.totalFee, paidAmount: Fields.paidAmount }).partial()), required: true },
  },
  responses: {
    200: { content: json(StudentSummary), description: 'Total bayar dan sudah dibayar diperbarui' },
    400: errors('Sudah dibayar lebih dari total bayar'),
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const studentRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listStudents(c.req.valid('query')), 200))
  .openapi(exportRoute, async (c) => xlsxResponse(c, await exportStudents(c.req.valid('query')), 'database-mahasiswa.xlsx') as never)
  .openapi(bulkPreviewRoute, async (c) => c.json(await previewBulkStatus(c.req.valid('json')), 200))
  .openapi(bulkApplyRoute, async (c) => c.json(await applyBulkStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(alumniStatusRoute, async (c) => c.json(await applyAlumniStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(bulkPlacementRoute, async (c) => {
    const { target, ...placement } = c.req.valid('json')
    return c.json(await applyBulkPlacement(target, placement, actorOf(c)), 200)
  })
  .openapi(createStudentRoute, async (c) => c.json(await createStudent(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(paymentRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'students',
    middleware: allow('staf_akademik'),
    columns: STUDENT_COLUMNS,
    templateFilename: 'template-mahasiswa.xlsx',
    returns: 'summary',
    run: importStudents,
  }))
  // After the fixed paths (export, import-template) so {id} never swallows them
  .openapi(getRoute, async (c) => c.json(await getStudent(c.req.valid('param').id), 200))

export const studentMeRoutes = createRouter()
  .openapi(supervisedRoute, async (c) => c.json(await mySupervisedStudents(c.get('user').id), 200))
  .openapi(supervisedPlacementRoute, async (c) => {
    const { ids, ojtPartnerId } = c.req.valid('json')
    return c.json(await applyBulkPlacement({ ids }, { ojtPartnerId }, actorOf(c), c.get('user').id), 200)
  })
