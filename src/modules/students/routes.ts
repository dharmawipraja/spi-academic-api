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
import { BulkStatusBody, BulkStatusPreview, BulkStatusPreviewBody, BulkStatusResult, applyBulkStatus, previewBulkStatus } from './bulk.ts'
import { AlumniStatusBody, AlumniStatusResult, applyAlumniStatus } from './alumni.ts'
import { StudentFilterQuery } from './filter.ts'
import { SortDir, StudentPage, StudentSort, exportStudents, listStudents } from './list.ts'
import { StudentHistory, studentHistory } from './history.ts'
import { SupervisedStudents, mySupervisedStudents } from './me.ts'
import { fixStudentPeriod } from './periods.ts'
import { STUDENT_COLUMNS, StudentSummary, addKelasClasses, cancelContinue, continueStudent, createStudent, getStudent, importStudents, updateStudent } from './service.ts'

const common = { tags: ['students'], security }
const Status = z.enum(MANUAL_STATUSES)

const Sorting = { sort: StudentSort.optional(), dir: SortDir.optional() }

// Students are Staf Akademik's work; the two amounts (Total bayar, Sudah dibayar) are kasir's, shown as they were last copied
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
  responses: {
    200: { content: json(BulkStatusPreview), description: 'Berapa mahasiswa yang akan berubah, per status sekarang; yang Training tidak dihitung bila tujuannya In house (dilewati, SEDANG_MAGANG)' },
    400: errors('Status Training dipilih (USE_MULAI_MAGANG: Training dimulai dengan Mulai magang)'),
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const bulkApplyRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/bulk-status',
  request: { body: { content: json(BulkStatusBody), required: true } },
  responses: {
    200: { content: json(BulkStatusResult), description: 'Status mahasiswa diubah, masing-masing status baru di riwayatnya; yang tidak bisa diubah dilewati dan disebut di skipped dengan alasannya, yang lain tetap diubah. Training ke Cuti atau Keluar mengakhiri magangnya (Berhenti) pada tanggal status.' },
    ...authErrors,
    400: errors('Status Training dipilih (USE_MULAI_MAGANG: Training dimulai dengan Mulai magang); tidak ada yang diubah'),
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

const supervisedRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/supervised-students',
  responses: { 200: { content: json(SupervisedStudents), description: 'Mahasiswa bimbingan dosen yang berstatus Training' }, ...authErrors },
})

const Fields = {
  nim: Nim,
  nik: Nik.nullable(),
  name: Name,
  gender: z.enum(genderEnum.enumValues),
  intakeYear: z.number().int().min(2000).max(2100),
  // Angkatan and No HP are required and never emptied (the owner, 2026-11-15), as in the form and the database
  angkatan: Angkatan,
  // Asal: the lower program a student entered at a higher program came from; null for a new student
  cameFromLevel: z.enum(LEVELS).nullable(),
  level: z.enum(LEVELS),
  jurusanId: z.uuid(),
  status: Status,
  // The WITA day the status began; a status change without it begins today
  statusSince: StatusSince,
  // Required when the status becomes Cuti or Keluar; not kept for the other statuses
  statusReason: Reason,
  email: Email.nullable(),
  phone: Phone,
  cohortId: z.uuid().nullable(),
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
        cameFromLevel: Fields.cameFromLevel.optional(),
        status: Status.optional(),
        statusSince: Fields.statusSince.optional(),
        statusReason: Fields.statusReason.optional(),
        email: Fields.email.optional(),
        cohortId: Fields.cohortId.optional(),
        // Only for a new Training student, who starts with this magang
        ojtPartnerId: z.uuid().nullable().optional(),
        supervisorId: z.uuid().nullable().optional(),
      }).strict()),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Mahasiswa dibuat' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, dosen pembimbing bukan dosen aktif, Cuti atau Keluar tanpa alasan (STATUS_REASON_REQUIRED), Training tanpa tempat OJT dan dosen pembimbing (PLACEMENT_REQUIRED), tempat OJT atau dosen pembimbing untuk status selain Training (PLACEMENT_NOT_TRAINING: diatur lewat Mulai magang), atau Asal bukan program di bawah Program (CAME_FROM_NOT_LOWER)'),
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
    body: { content: json(z.object(Fields).partial().strict()), required: true },
  },
  responses: {
    200: { content: json(StudentSummary), description: 'Mahasiswa diperbarui' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa, Cuti atau Keluar tanpa alasan (STATUS_REASON_REQUIRED), status Training dipilih (USE_MULAI_MAGANG), Training diubah ke In house (USE_KEMBALI_MAGANG), tanggal Cuti atau Keluar sebelum tempat magang terakhirnya dimulai (BEFORE_MAGANG_START), status baru sebelum status sekarang dimulai (PERIOD_DATE), Sejak atau Alasan saja yang diubah dengan aturan Perbaiki riwayat status (PERIOD_DATE, PERIOD_FROM_MAGANG, BEFORE_MAGANG_START), program data lanjutan tidak lagi lebih tinggi dari program sebelumnya di jurusan yang sama (PROGRAM_ORDER), Asal bukan program di bawah Program (CAME_FROM_NOT_LOWER), Asal diisi pada data hasil Lanjut program (CAME_FROM_CONTINUED), atau NIM yang sudah cocok dengan data kasir diganti ke NIM yang tidak ada di kasir atau saat kasir tidak bisa dihubungi (NIM_LOCKED)'),
    ...authErrors,
    404: errors('Mahasiswa, jurusan atau kelas tidak ditemukan'),
    409: errors('NIM (milik orang lain) atau email sudah digunakan, mahasiswa ini sudah punya data lain yang berstatus In house, Training atau Cuti, statusnya sudah Lulus atau Naik program (STATUS_LOCKED), program, jurusan atau kelasnya terkunci (PROGRAM_LOCKED), program atau jurusan diubah setelah mahasiswa punya kelas kuliah (PROGRAM_HAS_CLASSES), program diubah pada data yang sudah punya program berikutnya (NOT_NEWEST_PROGRAM), atau kelas mahasiswa yang sudah punya kelas kuliah diganti saat belum ada semester aktif (NO_ACTIVE_TERM)'),
    422: errors('Data tidak valid'),
  },
})

// Perbaiki on the status card: one period's day, and a Cuti or Keluar's reason
const fixPeriodRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}/periods/{periodId}',
  request: {
    params: z.object({ id: z.uuid(), periodId: z.uuid() }),
    body: { content: json(z.object({ startedOn: StatusSince, reason: Reason.optional() }).strict().openapi('FixPeriodBody')), required: true },
  },
  responses: {
    200: { content: json(StudentSummary), description: 'Tanggal (dan alasan Cuti atau Keluar) di riwayat status diperbaiki. Cuti atau Keluar yang menghentikan magang ikut memindahkan tanggal berhentinya.' },
    400: errors('Tanggal di luar tanggal status sebelum dan sesudahnya, atau melewati hari ini (PERIOD_DATE), tanggal yang dicatat lewat magang (PERIOD_FROM_MAGANG), Lulus atau Naik program (PERIOD_LOCKED), alasan untuk status selain Cuti dan Keluar (PERIOD_REASON), atau tanggal berhenti sebelum tempat magang terakhirnya dimulai (BEFORE_MAGANG_START)'),
    ...authErrors,
    404: errors('Mahasiswa atau status di riwayatnya tidak ditemukan'),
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
        level: Fields.level, jurusanId: Fields.jurusanId, intakeYear: Fields.intakeYear, angkatan: Fields.angkatan, cohortId: Fields.cohortId.optional(),
      }).strict().openapi('ContinueStudentBody')),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Data baru mahasiswa untuk program berikutnya: NIM yang sama, In house sejak hari ini. Data program sebelumnya yang In house atau Cuti ditutup sebagai Naik program (keluar dari kelas dan kelas kuliahnya mulai semester aktif); yang sudah Lulus tidak berubah.' },
    400: errors('Program baru tidak lebih tinggi atau jurusannya lain (PROGRAM_ORDER), program itu sudah ada (SAME_PROGRAM), atau kelas tidak sesuai jurusan, program dan tahun masuk'),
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
    409: errors('Data ini bukan hasil Lanjut program atau sudah lanjut lagi (NOT_CONTINUED), atau program baru sudah dipakai: bukan In house, sudah punya kelas kuliah, catatan magang atau data kelulusan (CONTINUE_IN_USE)'),
  },
})

// Tambah ke kelas kuliah semester ini: for a student back from the tempat magang with classes left (W-16)
const kelasClassesRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/kelas-classes',
  request: { params: IdParam },
  responses: {
    200: { content: json(z.object({ added: z.number().int() }).openapi('KelasClassesResult')), description: 'Mahasiswa In house ditambahkan ke kelas kuliah kelasnya yang belum diikutinya, mulai semester aktif; added 0 bila sudah ikut semua' },
    400: errors('Mahasiswa bukan In house (NOT_IN_HOUSE), atau belum punya kelas (NO_KELAS)'),
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Belum ada semester aktif (NO_ACTIVE_TERM)'),
  },
})

export const studentRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listStudents(c.req.valid('query')), 200))
  .openapi(exportRoute, async (c) => xlsxResponse(c, await exportStudents(c.req.valid('query'), actorOf(c)), 'database-mahasiswa.xlsx') as never)
  .openapi(bulkPreviewRoute, async (c) => c.json(await previewBulkStatus(c.req.valid('json')), 200))
  .openapi(bulkApplyRoute, async (c) => c.json(await applyBulkStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(alumniStatusRoute, async (c) => c.json(await applyAlumniStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(createStudentRoute, async (c) => c.json(await createStudent(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(fixPeriodRoute, async (c) => c.json(await fixStudentPeriod(c.req.valid('param').id, c.req.valid('param').periodId, c.req.valid('json'), actorOf(c)), 200))
  .openapi(continueRoute, async (c) => c.json(await continueStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 201))
  .openapi(cancelContinueRoute, async (c) => c.json(await cancelContinue(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(kelasClassesRoute, async (c) => c.json(await addKelasClasses(c.req.valid('param').id, actorOf(c)), 200))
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
