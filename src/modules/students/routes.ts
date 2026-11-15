import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Angkatan, Email, Name, Nik, Nim, Phone, Reason, StatusSince } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { PaginationQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { LEVELS } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { MANUAL_STATUSES, genderEnum } from './schema.ts'
import {
  BulkPlacementBody, BulkPlacementResult, BulkStatusBody, BulkStatusPreview, BulkStatusPreviewBody, BulkStatusResult, SupervisedPlacementBody, applyBulkPlacement, applyBulkStatus, previewBulkStatus,
} from './bulk.ts'
import { AlumniStatusBody, AlumniStatusResult, applyAlumniStatus } from './alumni.ts'
import { StudentFilterQuery } from './filter.ts'
import { SortDir, StudentPage, StudentSort, exportStudents, listStudents } from './list.ts'
import { StudentHistory, studentHistory } from './history.ts'
import { SupervisedStudents, mySupervisedStudents } from './me.ts'
import { STUDENT_COLUMNS, StudentSummary, cancelContinue, continueStudent, createStudent, getStudent, importStudents, updateStudent } from './service.ts'

const common = { tags: ['students'], security }
const Status = z.enum(MANUAL_STATUSES)

const Sorting = { sort: StudentSort.optional(), dir: SortDir.optional() }

// Students are Staf Akademik's work, the two amounts (Total bayar, Sudah dibayar) included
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
  request: { body: { content: json(BulkStatusPreviewBody), required: true } },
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
    400: errors('Ada mahasiswa yang akan menjadi Training tanpa tempat OJT atau dosen pembimbing (PLACEMENT_REQUIRED); details.nims berisi NIM-nya dan tidak ada yang diubah'),
    409: errors('Ada mahasiswa yang sudah punya data lain yang berstatus In house, Training atau Cuti; details.nims berisi NIM-nya dan tidak ada yang diubah'),
    422: errors('Data tidak valid, atau alasan kosong untuk Cuti dan Keluar'),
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
    200: { content: json(AlumniStatusResult), description: 'Status alumni diatur, atau dihapus dengan alumniStatus null; mahasiswa yang belum Lulus dilewati dan disebut di skipped' },
    ...authErrors,
    409: errors('Status alumni tidak bisa dihapus setelah gelombang wisuda mahasiswa ditutup (ALUMNI_LOCKED); details.nims berisi NIM-nya dan tidak ada yang diubah'),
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
  // Asal: the lower program a student entered at a higher program came from; null for a new student
  cameFromLevel: z.enum(LEVELS).nullable(),
  level: z.enum(LEVELS),
  jurusanId: z.uuid(),
  status: Status,
  // The WITA day the status began; a status change without it begins today
  statusSince: StatusSince,
  // Required when the status becomes Cuti or Keluar; not kept for the other statuses
  statusReason: Reason,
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
        cameFromLevel: Fields.cameFromLevel.optional(),
        status: Status.optional(),
        statusSince: Fields.statusSince.optional(),
        statusReason: Fields.statusReason.optional(),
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
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, dosen pembimbing bukan dosen aktif, sudah dibayar lebih dari total bayar, Cuti atau Keluar tanpa alasan (STATUS_REASON_REQUIRED), Training tanpa tempat OJT dan dosen pembimbing (PLACEMENT_REQUIRED), atau Asal bukan program di bawah Program (CAME_FROM_NOT_LOWER)'),
    ...authErrors,
    404: errors('Jurusan, kelas atau mitra (tempat OJT) tidak ditemukan'),
    409: errors('NIM, NIK (milik mahasiswa lain; pesannya menyebut namanya dan menunjuk Lanjut program) atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const historyRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/{id}/history',
  request: { params: IdParam },
  responses: {
    200: { content: json(StudentHistory), description: 'Semua program mahasiswa dan kelas kuliah di program ini dan sebelumnya' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
  },
})

const getRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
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
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, dosen pembimbing bukan dosen aktif, sudah dibayar lebih dari total bayar, Cuti atau Keluar tanpa alasan (STATUS_REASON_REQUIRED), Training tanpa tempat OJT dan dosen pembimbing (PLACEMENT_REQUIRED), program data lanjutan tidak lagi lebih tinggi dari program sebelumnya di jurusan yang sama (PROGRAM_ORDER), Asal bukan program di bawah Program (CAME_FROM_NOT_LOWER) atau Asal diisi pada data hasil Lanjut program (CAME_FROM_CONTINUED)'),
    ...authErrors,
    404: errors('Mahasiswa, jurusan, kelas atau mitra (tempat OJT) tidak ditemukan'),
    409: errors('NIM (milik orang lain) atau email sudah digunakan, mahasiswa ini sudah punya data lain yang berstatus In house, Training atau Cuti, statusnya sudah Lulus atau Naik program (STATUS_LOCKED), program, jurusan atau kelasnya terkunci (PROGRAM_LOCKED), program atau jurusan diubah setelah mahasiswa punya kelas kuliah (PROGRAM_HAS_CLASSES), program diubah pada data yang sudah punya program berikutnya (NOT_NEWEST_PROGRAM), atau kelas mahasiswa yang sudah punya kelas kuliah diganti saat belum ada semester aktif (NO_ACTIVE_TERM)'),
    422: errors('Data tidak valid'),
  },
})

// Lanjut program: the same person and NIM, a new entry for a higher program in the same jurusan
const continueRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/continue',
  request: {
    params: IdParam,
    body: {
      content: json(z.object({
        level: Fields.level, jurusanId: Fields.jurusanId, intakeYear: Fields.intakeYear, angkatan: Fields.angkatan.optional(), cohortId: Fields.cohortId.optional(),
        // Total bayar baru for the student's one payment account; left out, it stays as it is. Sudah dibayar carries over.
        totalFee: Fields.totalFee.unwrap().optional(),
      }).openapi('ContinueStudentBody')),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Data baru mahasiswa untuk program berikutnya: NIM yang sama, In house sejak hari ini. Data program sebelumnya yang In house atau Cuti ditutup sebagai Naik program (keluar dari kelas dan kelas kuliahnya mulai semester aktif); yang sudah Lulus tidak berubah.' },
    400: errors('Program baru tidak lebih tinggi atau jurusannya lain (PROGRAM_ORDER), program itu sudah ada (SAME_PROGRAM), kelas tidak sesuai jurusan, program dan tahun masuk, atau Total bayar kurang dari Sudah dibayar (PAID_OVER_TOTAL)'),
    ...authErrors,
    404: errors('Mahasiswa atau kelas tidak ditemukan'),
    409: errors('Mahasiswa sedang Training (TRAINING_IN_PROGRESS), Keluar atau sudah Naik program (NOT_CONTINUABLE), sudah lanjut dari data ini (NOT_NEWEST_PROGRAM), sudah punya data lain yang berstatus In house, Training atau Cuti, atau punya kelas kuliah saat belum ada semester aktif (NO_ACTIVE_TERM)'),
    422: errors('Data tidak valid'),
  },
})

// Batalkan lanjut program: `id` is the newer entry; the answer is the earlier one, back as it was
const cancelContinueRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/cancel-continue',
  request: { params: IdParam },
  responses: {
    200: { content: json(StudentSummary), description: 'Data program sebelumnya, kembali seperti sebelum Lanjut program; data program baru dihapus. Total bayar dan Sudah dibayar tidak berubah.' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Data ini bukan hasil Lanjut program atau sudah lanjut lagi (NOT_CONTINUED), atau program baru sudah dipakai: bukan In house, sudah punya kelas kuliah, tempat OJT, dosen pembimbing atau data kelulusan (CONTINUE_IN_USE)'),
  },
})

export const studentRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listStudents(c.req.valid('query')), 200))
  .openapi(exportRoute, async (c) => xlsxResponse(c, await exportStudents(c.req.valid('query'), actorOf(c)), 'database-mahasiswa.xlsx') as never)
  .openapi(bulkPreviewRoute, async (c) => c.json(await previewBulkStatus(c.req.valid('json')), 200))
  .openapi(bulkApplyRoute, async (c) => c.json(await applyBulkStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(alumniStatusRoute, async (c) => c.json(await applyAlumniStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(bulkPlacementRoute, async (c) => {
    const { target, ...placement } = c.req.valid('json')
    return c.json(await applyBulkPlacement(target, placement, actorOf(c)), 200)
  })
  .openapi(createStudentRoute, async (c) => c.json(await createStudent(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(continueRoute, async (c) => c.json(await continueStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 201))
  .openapi(cancelContinueRoute, async (c) => c.json(await cancelContinue(c.req.valid('param').id, actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'students',
    middleware: allow('staf_akademik'),
    columns: STUDENT_COLUMNS,
    templateFilename: 'template-mahasiswa.xlsx',
    returns: 'summary',
    run: importStudents,
  }))
  // After the fixed paths (export, import-template) so {id} never swallows them
  .openapi(historyRoute, async (c) => c.json(await studentHistory(c.req.valid('param').id), 200))
  .openapi(getRoute, async (c) => c.json(await getStudent(c.req.valid('param').id), 200))

export const studentMeRoutes = createRouter()
  .openapi(supervisedRoute, async (c) => c.json(await mySupervisedStudents(c.get('user').id), 200))
  .openapi(supervisedPlacementRoute, async (c) => {
    const { ids, ojtPartnerId } = c.req.valid('json')
    return c.json(await applyBulkPlacement({ ids }, { ojtPartnerId }, actorOf(c), c.get('user').id), 200)
  })
