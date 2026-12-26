import { createRoute, z } from '@hono/zod-openapi'
import { MyDataDiri, MyDataDiriBody, myDataDiri, saveMyDataDiri } from './my-data-diri.ts'
import { MyNilai, myNilai } from './my-nilai.ts'
import { db } from '../../db/client.ts'
import { createRouter } from '../../lib/errors.ts'
import { Address, Angkatan, EmergencyName, EmergencyPhone, EmergencyRelation, BirthDate, BirthPlace, Email, Name, Nik, Nim, Phone, Reason, StatusSince } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, docxPdfContent, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { PaginationQuery } from '../../lib/pagination.ts'
import { pdfDownload, pdfResponses } from '../../lib/pdf-download.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { INTAKE_WAVES, LEVELS } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { StudentNilai, getStudentNilai } from '../magang/grades.ts'
import { StudentCourseNilai, studentCourseNilai } from '../offerings/nilai.ts'
import { MANUAL_STATUSES, genderEnum } from './schema.ts'
import { BulkStatusBody, BulkStatusPreview, BulkStatusPreviewBody, BulkStatusResult, applyBulkStatus, previewBulkStatus } from './bulk.ts'
import { LOGIN_ACTIVATION_LIMIT, LoginActivationBody, LoginActivationPreview, LoginActivationResult, applyLoginActivation, previewLoginActivation } from './login-activation.ts'
import { AlumniStatusBody, AlumniStatusResult, applyAlumniStatus } from './alumni.ts'
import { LunasConfirmed, LunasConfirmedBody, setLunasConfirmed } from './lunas-confirmed.ts'
import { StudentFilterQuery } from './filter.ts'
import { SortDir, StudentFacets, StudentPage, StudentSort, countMatching, exportStudents, listStudents, studentFacets } from './list.ts'
import { StudentChangePage, studentChanges } from './changes.ts'
import { StudentHistory, studentHistory } from './history.ts'
import { SupervisedStudents, mySupervisedStudents } from './my-supervised-students.ts'
import { fixStudentPeriod } from './periods.ts'
import { DOCUMENTS, FORMATS, studentDocument } from './documents.ts'
import { PRIOR_GRADE_COLUMNS, importPriorGrades, priorGradeRoutes } from './prior-grades.ts'
import { Transkrip, transkripOf } from './transkrip.ts'
import { createStudent, studentDocumentOf } from './service.ts'
import { STUDENT_COLUMNS, importStudents } from './import.ts'
import { StudentSummary, getStudent } from './summary.ts'
import { cancelContinue, continueStudent } from './continue.ts'
import { updateStudent } from './update.ts'
import type { StudentDocument } from './service.ts'

const common = { tags: ['students'], security }
// Who reads the Mahasiswa list and one student's page: Pimpinan only reads (owner, 2026-11-30); every change and the Excel
// download stay with Staf Akademik
const STUDENT_READERS = ['staf_akademik', 'pimpinan'] as const
const Status = z.enum(MANUAL_STATUSES)

const Sorting = { sort: StudentSort.optional(), dir: SortDir.optional() }

// Students are Staf Akademik's work; the two amounts (Total bayar, Sudah dibayar) are kasir's, shown as they were last copied
const listRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/',
  request: {
    query: StudentFilterQuery.extend({ ...Sorting, page: PaginationQuery.shape.page, pageSize: z.coerce.number().int().min(1).max(100).default(50) }),
  },
  responses: { 200: { content: json(StudentPage), description: 'Satu halaman daftar mahasiswa dan totalnya. Jumlah per filter ada di /students/facets' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Registered before /{id}
const exportRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/export',
  request: { query: StudentFilterQuery.extend(Sorting) },
  responses: { 200: { content: xlsxContent, description: 'Excel berisi semua mahasiswa yang cocok dengan pencarian dan filter. Dengan satu daftar Magang (magang berisi satu nilai), isinya kolom daftar itu dan namanya magang-<daftar>.xlsx' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Registered before /{id}. Only the number, for the staff Beranda's lines: the list also works out its filter counts
const countRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/count',
  request: { query: StudentFilterQuery },
  responses: { 200: { content: json(z.object({ total: z.number().int() }).openapi('StudentCount')), description: 'Jumlah mahasiswa yang cocok dengan pencarian dan filter, sama dengan total daftarnya' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Registered before /{id}. Its own request, as it doesn't change with the page or the sort
const facetsRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/facets',
  request: { query: StudentFilterQuery },
  responses: { 200: { content: json(StudentFacets), description: 'Jumlah per pilihan tiap filter, dan kotak Lunas / Belum lunas, untuk pencarian dan filter ini' }, ...authErrors, 422: errors('Data tidak valid') },
})

// Both registered before /{id}
const bulkPreviewRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/bulk-status/preview',
  request: { body: { content: json(BulkStatusPreviewBody), required: true } },
  responses: {
    200: { content: json(BulkStatusPreview), description: 'Apa yang dilakukan Ubah status massal dengan isian yang sama: berapa mahasiswa per status sekarang, berapa yang akan berubah (changing), dan siapa yang dilewati beserta alasannya (skipped), sama dengan hasilnya nanti' },
    400: errors('Status Magang dipilih (USE_MULAI_MAGANG: Magang dimulai dengan Mulai magang)'),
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
    200: { content: json(BulkStatusResult), description: 'Status mahasiswa diubah, masing-masing status baru di riwayatnya; yang tidak bisa diubah dilewati dan disebut di skipped dengan alasannya, yang lain tetap diubah. Magang ke Cuti atau Keluar mengakhiri magangnya (Berhenti) pada tanggal status.' },
    ...authErrors,
    400: errors('Status Magang dipilih (USE_MULAI_MAGANG: Magang dimulai dengan Mulai magang); tidak ada yang diubah'),
    422: errors('Data tidak valid, atau alasan kosong untuk Cuti dan Keluar'),
  },
})

// Aktifkan akun login, both registered before /{id}
const loginActivationPreviewRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/login-activation/preview',
  request: { body: { content: json(LoginActivationBody), required: true } },
  responses: {
    200: { content: json(LoginActivationPreview), description: 'Apa yang dilakukan Aktifkan akun login dengan isian yang sama: berapa akun yang dikirimi kata sandi sementara (sending, satu per mahasiswa walau programnya lebih dari satu), siapa yang dilewati beserta alasannya, apakah melewati batas (tooMany), dan apakah email SPI sudah diatur (mailConfigured)' },
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const loginActivationRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/login-activation',
  request: { body: { content: json(LoginActivationBody), required: true } },
  responses: {
    200: { content: json(LoginActivationResult), description: 'Setiap akun yang dipilih mendapat kata sandi sementara baru (berlaku 7 hari) yang dikirim ke emailnya sendiri. Yang emailnya gagal terkirim disebut di failed (SEND_FAILED; setelah tiga gagal berturut-turut sisanya tidak dicoba) dan tetap Menunggu login, begitu pula yang kata sandinya diubah lagi sebelum emailnya terkirim (PASSWORD_CHANGED); yang dilewati disebut di skipped.' },
    ...authErrors,
    400: errors(`Lebih dari ${LOGIN_ACTIVATION_LIMIT} akun sekali kirim (TOO_MANY_ACCOUNTS); tidak ada yang diubah`),
    409: errors('Email SPI belum diatur (MAIL_NOT_CONFIGURED); tidak ada yang diubah'),
    503: errors('Gmail tidak bisa dihubungi saat diperiksa sebelum mulai (MAIL_UNREACHABLE); tidak ada yang diubah'),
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
    200: { content: json(AlumniStatusResult), description: 'Status alumni diatur, atau dihapus dengan alumniStatus null; data program yang tidak Lulus dilewati dan disebut satu per satu di skipped (BUKAN_LULUS)' },
    ...authErrors,
    409: errors('Status alumni tidak bisa dihapus setelah gelombang wisuda mahasiswa ditutup (ALUMNI_LOCKED); details.nims berisi NIM-nya dan tidak ada yang diubah'),
    422: errors('Data tidak valid'),
  },
})

const myDataDiriRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'get',
  path: '/data-diri',
  responses: { 200: { content: json(MyDataDiri), description: 'Data diri mahasiswa ini: yang diubah lewat Bagian Akademik (nama, NIM, NIK, jenis kelamin, tempat dan tanggal lahir, email, jurusan, program, kelas) dan yang diubahnya sendiri (No HP, alamat, kontak darurat)' }, ...authErrors, 404: errors('Akun ini belum punya data mahasiswa (STUDENT_NOT_FOUND)') },
})

const saveMyDataDiriRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'patch',
  path: '/data-diri',
  request: { body: { content: json(MyDataDiriBody), required: true } },
  responses: {
    200: { content: json(MyDataDiri), description: 'No HP, alamat dan kontak darurat mahasiswa ini disimpan, langsung berlaku, tercatat di riwayat' },
    ...authErrors,
    404: errors('Akun ini belum punya data mahasiswa (STUDENT_NOT_FOUND)'),
    409: errors('Bagian Akademik sudah mengubah data ini setelah halamannya dibuka (STUDENT_CHANGED)'),
    422: errors('Data tidak valid, kolom yang bukan miliknya ikut dikirim, atau kontak darurat tidak lengkap (KONTAK_DARURAT_TIDAK_LENGKAP)'),
  },
})

const myNilaiRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'get',
  path: '/nilai-saya',
  responses: { 200: { content: json(MyNilai), description: 'Nilai mahasiswa ini, seperti bagian Nilai di halaman mahasiswanya: nilai akhir tiap mata kuliah per semester (null sampai lengkap), nilai sebelum sistem, dan rata-rata ujian laporan magang serta tugas akhir setelah ketiga dosen lengkap; tanpa nilai komponen atau aspek' }, ...authErrors },
})

const supervisedRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/supervised-students',
  responses: { 200: { content: json(SupervisedStudents), description: 'Mahasiswa bimbingan dosen yang berstatus Magang' }, ...authErrors },
})

const Fields = {
  nim: Nim,
  nik: Nik.nullable(),
  name: Name,
  gender: z.enum(genderEnum.enumValues),
  // Required on add and in a Data diri edit (service.ts); the columns stay nullable for students made before
  birthPlace: BirthPlace,
  birthDate: BirthDate,
  address: Address.nullable(),
  // Kontak darurat (SAK-10), optional; the three together or none
  emergencyName: EmergencyName.nullable(),
  emergencyRelation: EmergencyRelation.nullable(),
  emergencyPhone: EmergencyPhone.nullable(),
  intakeYear: z.number().int().min(2000).max(2100),
  // Gelombang masuk: Reguler or Non-reguler; a kelas member shares the kelas's
  intakeWave: z.enum(INTAKE_WAVES),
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
        address: Fields.address.optional(),
        emergencyName: Fields.emergencyName.optional(),
        emergencyRelation: Fields.emergencyRelation.optional(),
        emergencyPhone: Fields.emergencyPhone.optional(),
        cameFromLevel: Fields.cameFromLevel.optional(),
        status: Status.optional(),
        statusSince: Fields.statusSince.optional(),
        statusReason: Fields.statusReason.optional(),
        email: Fields.email.optional(),
        cohortId: Fields.cohortId.optional(),
        // Reguler when left out (the forms always send it)
        intakeWave: Fields.intakeWave.optional(),
      }).strict()),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Mahasiswa dibuat' },
    400: errors('Kelas harus sesuai jurusan, tahun masuk dan gelombang masuk mahasiswa, Cuti atau Keluar tanpa alasan (STATUS_REASON_REQUIRED), status Magang (USE_MULAI_MAGANG: Magang dimulai dengan Mulai magang), atau Asal bukan program di bawah Program (CAME_FROM_NOT_LOWER)'),
    ...authErrors,
    404: errors('Jurusan atau kelas tidak ditemukan'),
    409: errors('NIM, NIK (milik mahasiswa lain; pesannya menyebut namanya dan menunjuk Lanjut program) atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const historyRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/{id}/history',
  request: { params: IdParam },
  responses: {
    200: { content: json(StudentHistory), description: 'Semua program mahasiswa dan mata kuliah di program ini dan sebelumnya' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
  },
})

// Riwayat perubahan: who changed what on the student, newest first (the box asks for the last 3)
const changesRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/{id}/changes',
  request: { params: IdParam, query: PaginationQuery },
  responses: {
    200: { content: json(StudentChangePage), description: 'Perubahan pada semua program mahasiswa dan wisudanya, terbaru lebih dulu, dan siapa yang menambahkannya' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

// Lunas, dikonfirmasi keuangan (SAK-111): Staf Akademik's tick on one program entry while kasir has no Total bayar
const lunasConfirmedRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'put',
  path: '/{id}/lunas-confirmed',
  request: { params: IdParam, body: { content: json(LunasConfirmedBody), required: true } },
  responses: {
    200: { content: json(LunasConfirmed), description: 'Centang Lunas, dikonfirmasi keuangan diatur (confirmed true) atau dihapus (false); keduanya null setelah dihapus' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Kasir sudah mencatat Total bayar mahasiswa ini, jadi lunas dibaca dari kasir (KASIR_ADA_TOTAL); menghapus centang tetap bisa'),
    422: errors('Data tidak valid'),
  },
})

const getRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    200: { content: json(StudentSummary), description: 'Satu mahasiswa' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
  },
})

const courseNilaiRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/{id}/course-nilai',
  request: { params: IdParam },
  responses: { 200: { content: json(StudentCourseNilai), description: 'Nilai mata kuliah mahasiswa per semester, semester terlama dulu' }, ...authErrors, 404: errors('Mahasiswa tidak ditemukan') },
})

const nilaiRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/{id}/nilai',
  request: { params: IdParam },
  responses: { 200: { content: json(StudentNilai), description: 'Nilai ujian laporan magang dan nilai tugas akhir (D3) mahasiswa: per ujian ketiga dosennya (Pembimbing, Penguji 1, Penguji 2) dengan nilai aspek perannya (Pembimbing tiga, Penguji lima) dan hasilnya, bobotnya, rata-ratanya setelah ketiganya lengkap, dan berapa dosen yang sudah lengkap (done dari 3); null bila belum ada magang yang dihitung atau tugas akhir' }, ...authErrors, 404: errors('Mahasiswa tidak ditemukan') },
})

const transkripRoute = createRoute({
  ...common,
  middleware: allow(...STUDENT_READERS),
  method: 'get',
  path: '/{id}/transkrip',
  request: { params: IdParam },
  responses: { 200: { content: json(Transkrip), description: 'Baris transkrip: mata kuliah dan nilai sebelum sistem urut semester lalu kode, lalu magang (Praktek Kerja Lapangan) dan tugas akhir (D3), masing-masing dengan kredit, angka, huruf dan K.N; jumlah kredit, jumlah K.N, IPK (null bila belum ada baris) dan berapa nilai yang belum ada (missing, tidak ikut dijumlah)' }, ...authErrors, 404: errors('Mahasiswa tidak ditemukan') },
})

// The laporan akhir and the D3 tugas akhir, for whoever reads the student page; never a Drive link (owner, 2026-12-04)
const studentDocumentRoute = (doc: StudentDocument, what: string) =>
  createRoute({
    ...common,
    middleware: allow(...STUDENT_READERS),
    method: 'get',
    path: `/{id}/${doc}`,
    request: { params: IdParam },
    responses: { ...authErrors, ...pdfResponses(`PDF ${what} mahasiswa`, `Mahasiswa tidak ditemukan atau ${what}nya belum diterima`) },
  })
const laporanRoute = studentDocumentRoute('laporan', 'laporan akhir')
const tugasAkhirRoute = studentDocumentRoute('tugas-akhir', 'tugas akhir')

// Dokumen kelulusan of a Lulus program (owner, 2026-12-01): Staf Akademik only, like the Excel downloads
const documentRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/{id}/documents/{document}',
  request: { params: IdParam.extend({ document: z.enum(DOCUMENTS) }), query: z.object({ format: z.enum(FORMATS) }) },
  responses: {
    200: { content: docxPdfContent, description: 'Transkrip nilai (dengan No Sertifikat, diberikan sekali pada unduhan transkrip pertama) atau sertifikat kelulusan sebagai Word atau PDF, dibuat dari data saat ini; dinamai <dokumen>-<NIM>.<docx|pdf>' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Program ini belum Lulus (BELUM_LULUS), atau transkrip diminta sebelum Pengaturan dokumen pernah disimpan (PENGATURAN_BELUM_DIKONFIRMASI)'),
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
    // version: the student's `version` when the form opened (absent from pages before this check, which skip it)
    // fromCohortId: the kelas the page saw the student in (null: none), sent by Keluarkan and Tambah mahasiswa (SAK-75)
    // leaveNilai: the courses a NILAI_TERTINGGAL named, sent again once staff agreed that their nilai stay behind (SAK-115)
    body: { content: json(z.object(Fields).partial().extend({ version: z.string().regex(/^\d{1,15}$/).optional(), fromCohortId: z.string().uuid().nullable().optional(), leaveNilai: z.array(z.string().uuid()).max(100).optional() }).strict()), required: true },
  },
  responses: {
    200: { content: json(StudentSummary), description: 'Mahasiswa diperbarui' },
    400: errors('Kelas harus sesuai jurusan, tahun masuk dan gelombang masuk mahasiswa, Cuti atau Keluar tanpa alasan (STATUS_REASON_REQUIRED), status Magang dipilih (USE_MULAI_MAGANG), Magang diubah ke In house (USE_KEMBALI_MAGANG), tanggal Cuti atau Keluar sebelum tempat magang terakhirnya dimulai (BEFORE_MAGANG_START), status baru sebelum status sekarang dimulai (PERIOD_DATE), Sejak atau Alasan saja yang diubah dengan aturan Perbaiki riwayat status (PERIOD_DATE, PERIOD_FROM_MAGANG, BEFORE_MAGANG_START), program data lanjutan tidak lagi lebih tinggi dari program sebelumnya di jurusan yang sama (PROGRAM_ORDER), Asal bukan program di bawah Program (CAME_FROM_NOT_LOWER), Asal diisi pada data hasil Lanjut program (CAME_FROM_CONTINUED), status dan kelas diubah sekaligus (STATUS_AND_KELAS), atau NIM yang sudah cocok dengan data kasir diganti ke NIM yang tidak ada di kasir atau saat kasir tidak bisa dihubungi (NIM_LOCKED)'),
    ...authErrors,
    // 403 also when the email changes on an account that also holds an employee role (EMAIL_ADMIN_ONLY)
    404: errors('Mahasiswa, jurusan atau kelas tidak ditemukan'),
    409: errors('NIM (milik orang lain) atau email sudah digunakan, mahasiswa ini sudah punya data lain yang berstatus In house, Magang atau Cuti, statusnya sudah Lulus atau Naik program (STATUS_LOCKED), program, jurusan atau kelasnya terkunci (PROGRAM_LOCKED), program atau jurusan diubah setelah mahasiswa punya mata kuliah (PROGRAM_HAS_CLASSES) atau nilai sebelum sistem (PROGRAM_HAS_PRIOR_GRADES), program diubah pada data yang sudah punya program berikutnya (NOT_NEWEST_PROGRAM), program diubah ke program tanpa tugas akhir saat tugas akhirnya sudah diunggah (TUGAS_AKHIR_ADA) atau dinilai (NILAI_ADA), kelas mahasiswa yang sudah punya mata kuliah diganti saat belum ada semester yang berjalan (NO_ACTIVE_TERM), isian yang sama sudah diubah orang lain setelah formulir dibuka, mahasiswa sudah tidak di kelas fromCohortId (STUDENT_CHANGED), atau pindah kelas membuat nilai semester ini tidak tampil lagi (NILAI_TERTINGGAL; details.courses menyebut mata kuliahnya, kirim id-nya di leaveNilai bila tetap dipindahkan)'),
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
    // Only what changed: a field left out stays as it is now, so a colleague's change to it isn't undone (SAK-80)
    body: { content: json(z.object({ startedOn: StatusSince.optional(), reason: Reason.optional() }).strict().openapi('FixPeriodBody')), required: true },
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
        // The previous entry's when left out
        intakeWave: Fields.intakeWave.optional(),
      }).strict().openapi('ContinueStudentBody')),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Data baru mahasiswa untuk program berikutnya: NIM yang sama, In house sejak hari ini. Data program sebelumnya yang In house atau Cuti ditutup sebagai Naik program (keluar dari kelas; mata kuliahnya semester ini tetap di daftar nilai, ditandai keluar); yang sudah Lulus tidak berubah.' },
    400: errors('Program baru tidak lebih tinggi atau jurusannya lain (PROGRAM_ORDER), program itu sudah ada (SAME_PROGRAM), atau kelas tidak sesuai jurusan, tahun masuk dan gelombang masuk'),
    ...authErrors,
    404: errors('Mahasiswa atau kelas tidak ditemukan'),
    409: errors('Mahasiswa sedang Magang (TRAINING_IN_PROGRESS), Keluar atau sudah Naik program (NOT_CONTINUABLE), sudah lanjut dari data ini (NOT_NEWEST_PROGRAM), sudah punya data lain yang berstatus In house, Magang atau Cuti, atau punya mata kuliah saat belum ada semester yang berjalan (NO_ACTIVE_TERM)'),
    422: errors('Data tidak valid'),
  },
})

// Urungkan lanjut program: `id` is the newer entry; the answer is the earlier one, back as it was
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
    409: errors('Data ini bukan hasil Lanjut program atau sudah lanjut lagi (NOT_CONTINUED), atau program baru sudah dipakai: bukan In house, sudah punya mata kuliah, catatan magang atau data kelulusan (CONTINUE_IN_USE), atau sudah punya tugas akhir (TUGAS_AKHIR_ADA) atau nilainya (NILAI_ADA)'),
  },
})

export const studentRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listStudents(c.req.valid('query')), 200))
  .openapi(facetsRoute, async (c) => c.json(await studentFacets(c.req.valid('query')), 200))
  .openapi(countRoute, async (c) => c.json({ total: await countMatching(c.req.valid('query')) }, 200))
  .openapi(exportRoute, async (c) => {
    const { file, filename } = await exportStudents(c.req.valid('query'), actorOf(c))
    return xlsxResponse(c, file, filename) as never
  })
  .openapi(documentRoute, async (c) => {
    const { id, document } = c.req.valid('param')
    const { file, filename, mime } = await studentDocument(id, document, c.req.valid('query').format, actorOf(c))
    return c.body(file as Uint8Array<ArrayBuffer>, 200, { 'Content-Type': mime, 'Content-Disposition': `attachment; filename="${filename}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' }) as never
  })
  .openapi(bulkPreviewRoute, async (c) => c.json(await previewBulkStatus(c.req.valid('json')), 200))
  .openapi(bulkApplyRoute, async (c) => c.json(await applyBulkStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(loginActivationPreviewRoute, async (c) => c.json(await previewLoginActivation(c.req.valid('json')), 200))
  .openapi(loginActivationRoute, async (c) => c.json(await applyLoginActivation(c.req.valid('json'), actorOf(c)), 200))
  .openapi(alumniStatusRoute, async (c) => c.json(await applyAlumniStatus(c.req.valid('json'), actorOf(c)), 200))
  .openapi(createStudentRoute, async (c) => c.json(await createStudent(c.req.valid('json'), actorOf(c)), 201))
  .openapi(courseNilaiRoute, async (c) => c.json(await studentCourseNilai(c.req.valid('param').id), 200))
  .openapi(nilaiRoute, async (c) => c.json(await getStudentNilai(c.req.valid('param').id), 200))
  .openapi(transkripRoute, async (c) => c.json(await transkripOf(db, c.req.valid('param').id), 200))
  .openapi(updateRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(fixPeriodRoute, async (c) => c.json(await fixStudentPeriod(c.req.valid('param').id, c.req.valid('param').periodId, c.req.valid('json'), actorOf(c)), 200))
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
  .route('/prior-grades', importRoutes({
    tag: 'students',
    middleware: allow('staf_akademik'),
    columns: PRIOR_GRADE_COLUMNS,
    templateFilename: 'template-nilai-sebelum-sistem.xlsx',
    returns: 'summary',
    run: importPriorGrades,
  }))
  .route('/', priorGradeRoutes)
  // After the fixed paths (export, import-template) so {id} never swallows them
  .openapi(historyRoute, async (c) => c.json(await studentHistory(c.req.valid('param').id), 200))
  .openapi(changesRoute, async (c) => c.json(await studentChanges(c.req.valid('param').id, c.req.valid('query')), 200))
  .openapi(getRoute, async (c) => c.json(await getStudent(c.req.valid('param').id), 200))
  .openapi(lunasConfirmedRoute, async (c) => c.json(await setLunasConfirmed(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(laporanRoute, async (c) => pdfDownload(c, await studentDocumentOf(c.req.valid('param').id, 'laporan')))
  .openapi(tugasAkhirRoute, async (c) => pdfDownload(c, await studentDocumentOf(c.req.valid('param').id, 'tugas-akhir')))

export const studentMeRoutes = createRouter()
  .openapi(myDataDiriRoute, async (c) => c.json(await myDataDiri(c.get('user').id), 200))
  .openapi(saveMyDataDiriRoute, async (c) => c.json(await saveMyDataDiri(c.get('user').id, actorOf(c), c.req.valid('json')), 200))
  .openapi(myNilaiRoute, async (c) => c.json(await myNilai(c.get('user').id), 200))
  .openapi(supervisedRoute, async (c) => c.json(await mySupervisedStudents(c.get('user').id), 200))
