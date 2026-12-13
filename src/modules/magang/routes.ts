import type { MiddlewareHandler } from 'hono'
import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { StatusSince } from '../../lib/fields.ts'
import { importRoutes, uploadLimit } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { pdfDownload, pdfResponses } from '../../lib/pdf-download.ts'
import { actorOf } from '../../lib/request.ts'
import type { AppEnv } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { BulkTarget } from '../students/bulk.ts'
import { LaporanPreview, LaporanResult, LaporanUndoBody, LuluskanResult, LulusUndoBody, luluskan, previewLaporan, undoLaporan, undoLulus, uploadLaporan } from './laporan.ts'
import { DosenExamNilai, DosenGradeBody, GradeBody, StudentNilai, saveDosenGrade, saveGrade } from './grades.ts'
import { NILAI_DOCUMENTS, NilaiStudent, nilaiDocumentOf, nilaiStudentsOf } from './nilai-students.ts'
import { NILAI_COLUMNS, importNilai } from './nilai-import.ts'
import { TugasAkhirUndoBody, undoTugasAkhir, uploadTugasAkhir } from './tugas-akhir.ts'
import { MagangBulkResult, changeSupervisor, fixMagang, fixMagangPlace, moveMagang, returnMagang, startMagang, undoMagangStep } from './service.ts'
import { MyMagang, myMagang } from './my-magang.ts'
import { MagangUndoStep } from './state.ts'

// The bodies live here, not in service.ts: the students module imports the magang service, and BulkTarget (from
// students/bulk.ts) used at load time there would close an import cycle
export const MagangStartBody = z.object({
  target: BulkTarget,
  // Tempat magang: one of the Mitra
  ojtPartnerId: z.uuid(),
  // An active dosen
  supervisorId: z.uuid(),
  // Mulai magang, a WITA day; today when left out. Not before the latest magang ended or the current status began.
  since: StatusSince.optional(),
}).strict().openapi('MagangStartBody')

export const MagangReturnBody = z.object({
  target: BulkTarget,
  // Kembali dari tempat magang, a WITA day; today when left out
  on: StatusSince.optional(),
}).strict().openapi('MagangReturnBody')

// The dosen pembimbing stays (a new one is Ganti dosen pembimbing, ruling R12); a body that sends one is refused, like any unknown field
export const MagangMoveBody = z.object({
  target: BulkTarget,
  // The new Tempat magang
  ojtPartnerId: z.uuid(),
  // The day of the move, after the current place's start; today when left out
  on: StatusSince.optional(),
}).strict().openapi('MagangMoveBody')

export const MagangSupervisorBody = z.object({ target: BulkTarget, supervisorId: z.uuid() }).strict().openapi('MagangSupervisorBody')

const Ids = z.array(z.uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, 'Mahasiswa yang sama dipilih dua kali.')


// Urungkan the last magang step of these students; `step` is the one the screen offered, so a student whose last step
// has changed since is skipped (LANGKAH_BERUBAH). `supervisorId`: an active dosen who takes over a magang that Urungkan
// kembali or berhenti reopens under a dosen no longer active; without it such a student is skipped (PEMBIMBING_TIDAK_AKTIF).
export const MagangUndoBody = z.object({ ids: Ids, step: MagangUndoStep, supervisorId: z.uuid().optional() }).strict().openapi('MagangUndoBody')

// Perbaiki one place of a magang: only the fields sent change
export const MagangPlaceFix = z.object({
  // Tempat magang of this place
  partnerId: z.uuid().optional(),
  // The day this place began (the first place's is Mulai magang): after the place before it, before the next
  startedOn: StatusSince.optional(),
}).strict().openapi('MagangPlaceFix')

// Perbaiki a magang that has ended: only the fields sent change
export const MagangFix = z.object({
  // Kembali only (a Berhenti day belongs to the Cuti or Keluar that stopped the magang: Perbaiki on that status): not
  // before the last place began, nor after the day its laporan came in
  endedOn: StatusSince.optional(),
  // Any dosen, switched off since or not; a running magang's dosen changes only through Ganti dosen pembimbing
  supervisorId: z.uuid().optional(),
}).strict().openapi('MagangFix')

// Luluskan: In house students whose laporan is in, once the nilai ujian laporan magang passed and biaya kuliah is lunas (the Laporan diterima list)
export const MagangLuluskanBody = z.object({ target: BulkTarget }).strict().openapi('MagangLuluskanBody')

const LaporanForm = z.object({
  studentProfileId: z.uuid(),
  file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }),
  // Tanggal kembali, for a Magang student only (refused for anyone else): the day the magang ends as Kembali; today when left out
  returnedOn: StatusSince.optional(),
}).strict()

const TugasAkhirForm = z.object({
  studentProfileId: z.uuid(),
  file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }),
}).strict()

const common = { tags: ['magang'], security, middleware: allow('staf_akademik') }

const laporanPreviewRoute = createRoute({
  ...common,
  method: 'get',
  path: '/laporan/preview',
  request: { query: z.object({ studentProfileId: z.uuid() }) },
  responses: {
    200: { content: json(LaporanPreview), description: 'Apa yang terjadi bila laporan akhir mahasiswa ini diunggah sekarang: diterima, atau filenya diganti' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Laporan tidak bisa diterima: statusnya Cuti, Keluar atau Naik program (NOT_STUDYING), atau belum magang atau magangnya berhenti (MAGANG_REQUIRED)'),
    422: errors('Data tidak valid'),
  },
})

const laporanRoute = createRoute({
  ...common,
  middleware: [...allow('staf_akademik'), uploadLimit] as MiddlewareHandler<AppEnv>[],
  method: 'post',
  path: '/laporan',
  request: { body: { content: { 'multipart/form-data': { schema: LaporanForm } }, required: true } },
  responses: {
    200: { content: json(LaporanResult), description: 'Laporan akhir diterima; mahasiswa tetap In house menunggu nilai dan Luluskan (unggahan tidak pernah meluluskan), dan mahasiswa Magang sekaligus kembali dari tempat magang. Laporan yang sudah ada atau milik mahasiswa Lulus: hanya filenya yang diganti' },
    ...authErrors,
    400: errors('Tanggal kembali sebelum tempat magangnya sekarang dimulai (BEFORE_MAGANG_START), atau diisi untuk mahasiswa yang bukan Magang (TANGGAL_KEMBALI_BUKAN_TRAINING)'),
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Laporan tidak bisa diterima: statusnya Cuti, Keluar atau Naik program (NOT_STUDYING), atau belum magang atau magangnya berhenti (MAGANG_REQUIRED)'),
    413: errors('File lebih dari 10 MB'),
    415: errors('Laporan harus berupa PDF'),
    422: errors('Data tidak valid'),
    502: errors('Google Drive tidak bisa dihubungi'),
    503: errors('Google Drive belum diatur, aksesnya perlu diatur ulang, atau penyimpanannya penuh'),
  },
})

const nilaiRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/nilai',
  request: { body: { content: json(GradeBody), required: true } },
  responses: {
    200: { content: json(StudentNilai), description: 'Satu dosen penilai satu ujian (ujian laporan magang atau tugas akhir D3) disimpan: dosennya (Penguji 1, Penguji 2, Pembimbing tugas akhir; null menghapusnya) dan/atau nilai aspek perannya (Pembimbing tiga, Penguji lima); yang tidak dikirim tidak berubah, null mengosongkan. Dosen baru mengosongkan nilai dosen sebelumnya. Jawabannya nilai mahasiswa itu: ketiga dosen, bobot, rata-rata dan berapa yang sudah lengkap' },
    ...authErrors,
    400: errors('Dosen bukan dosen yang aktif (NOT_A_LECTURER)'),
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Sudah Lulus atau Naik program, atau magangnya milik program yang sudah Lulus (NILAI_TERKUNCI); magang terakhirnya belum Kembali (MAGANG_BELUM_KEMBALI); programnya tidak punya tugas akhir (TUGAS_AKHIR_TIDAK_ADA); nilai tanpa laporan (LAPORAN_BELUM_ADA), tanpa tugas akhir (TUGAS_AKHIR_BELUM_ADA) atau tanpa dosennya (PENGUJI_BELUM_ADA); dosen yang sudah menjadi penilai lain ujian itu (DOSEN_SAMA); menghapus dosen yang sudah mengisi nilai (NILAI_ADA), atau nilai yang diubah baru disimpan orang lain sejak `before` dimuat (NILAI_BERUBAH)'),
    422: errors('Data tidak valid, termasuk dosen untuk Pembimbing ujian laporan magang (itu dosen pembimbing magangnya), atau aspek milik peran lain (ASPEK_SALAH)'),
  },
})

const tugasAkhirRoute = createRoute({
  ...common,
  middleware: [...allow('staf_akademik'), uploadLimit] as MiddlewareHandler<AppEnv>[],
  method: 'post',
  path: '/tugas-akhir',
  request: { body: { content: { 'multipart/form-data': { schema: TugasAkhirForm } }, required: true } },
  responses: {
    200: { content: json(LaporanResult), description: 'Tugas akhir D3 diterima (diterima), atau filenya diganti dan tanggal diterimanya tetap (ganti_file; untuk mahasiswa Lulus hanya ini)' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Programnya tidak punya tugas akhir (TUGAS_AKHIR_TIDAK_ADA), magangnya belum lulus: laporan dan nilai ujian laporan magang dari ketiga dosen (MAGANG_BELUM_LULUS), atau bukan In house (NOT_STUDYING)'),
    413: errors('File lebih dari 10 MB'),
    415: errors('Tugas akhir harus berupa PDF'),
    422: errors('Data tidak valid'),
    502: errors('Google Drive tidak bisa dihubungi'),
    503: errors('Google Drive belum diatur, aksesnya perlu diatur ulang, atau penyimpanannya penuh'),
  },
})

const tugasAkhirUndoRoute = createRoute({
  ...common,
  method: 'post',
  path: '/tugas-akhir/undo',
  request: { body: { content: json(TugasAkhirUndoBody), required: true } },
  responses: {
    204: { description: 'Urungkan unggah tugas akhir: dokumennya dibuang ke tempat sampah Drive; dosen penilai yang sudah dipilih (Pembimbing, Penguji 1, Penguji 2) tetap' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Belum ada tugas akhir (TUGAS_AKHIR_BELUM_ADA), bukan In house (NOT_STUDYING), atau nilai tugas akhirnya sudah diisi (NILAI_ADA)'),
    422: errors('Data tidak valid'),
  },
})

const luluskanRoute = createRoute({
  ...common,
  method: 'post',
  path: '/luluskan',
  request: { body: { content: json(MagangLuluskanBody), required: true } },
  responses: {
    200: { content: json(LuluskanResult), description: 'Mahasiswa yang laporannya sudah diterima, nilai ujian laporan magangnya (rata-rata ketiga dosen) lulus, untuk D3 tugas akhirnya diterima dan nilai tugas akhirnya lulus, setiap semester kurikulumnya sudah diikuti dan nilai mata kuliahnya lulus, dan biaya kuliahnya lunas (kasir dibaca ulang) menjadi Lulus hari ini dan masuk wisuda; yang lain dilewati dan disebut di skipped (NILAI_BELUM_ADA, NILAI_TIDAK_LULUS, TUGAS_AKHIR_BELUM_ADA, KURIKULUM_BELUM_SELESAI, NILAI_MATA_KULIAH, BIAYA_KULIAH_BELUM_LUNAS dengan sisanya, LAPORAN_BELUM_ADA, BUKAN_IN_HOUSE). kasirSyncedAt: kapan angka yang dipakai terakhir diambil dari kasir' },
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const laporanUndoRoute = createRoute({
  ...common,
  method: 'post',
  path: '/laporan/undo',
  request: { body: { content: json(LaporanUndoBody), required: true } },
  responses: {
    204: { description: 'Urungkan unggah laporan, selama unggahan itu langkah terakhirnya: laporannya dibuang ke tempat sampah Drive, Lulus dan data wisuda yang dibuatnya dihapus, dan magang yang diakhirinya berjalan lagi (kembali Magang sejak Mulai), di bawah supervisorId bila dosen pembimbingnya sudah tidak aktif' },
    ...authErrors,
    400: errors('Dosen pembimbing pengganti bukan dosen aktif (NOT_A_LECTURER)'),
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Tidak bisa diurungkan, dengan satu penyebab: UNDO_ATTENDED, UNDO_LATER_PROGRAM, UNDO_ALUMNI, UNDO_FEE_PAID, UNDO_TIDAK_IKUT, UNDO_NOMOR_SERTIFIKAT; Lulus ini dari Luluskan (USE_URUNGKAN_LULUS); langkah terakhirnya lain (LANGKAH_BERUBAH); dosen pembimbingnya tidak aktif dan tidak ada pengganti (PEMBIMBING_TIDAK_AKTIF) atau penggantinya sudah menjadi penguji ujian laporan magangnya (DOSEN_SAMA); nilai ujian laporan magangnya sudah diisi (NILAI_ADA); atau data lain mahasiswa itu sedang aktif (ANOTHER_PROFILE_ACTIVE)'),
    422: errors('Data tidak valid'),
  },
})

const lulusUndoRoute = createRoute({
  ...common,
  method: 'post',
  path: '/lulus/undo',
  request: { body: { content: json(LulusUndoBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Urungkan lulus: Lulus dan data wisudanya dihapus; laporan dan nilainya tetap, jadi mahasiswa kembali ke daftar Laporan diterima. Yang tidak bisa diurungkan dilewati dan disebut di skipped, dengan satu penyebab: UNDO_ATTENDED, UNDO_LATER_PROGRAM, UNDO_ALUMNI, UNDO_FEE_PAID, UNDO_TIDAK_IKUT, UNDO_NOMOR_SERTIFIKAT; bukan Lulus (LANGKAH_BERUBAH); Lulus ini dari unggah laporan (USE_URUNGKAN_LAPORAN); atau mahasiswa tidak ditemukan (TIDAK_DITEMUKAN)' },
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const startRoute = createRoute({
  ...common,
  method: 'post',
  path: '/start',
  request: { body: { content: json(MagangStartBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Belum magang (In house, belum pernah magang atau magang terakhirnya berhenti) mulai magang dan menjadi Magang sejak hari Mulai; yang lain dilewati dan disebut di skipped (BUKAN_IN_HOUSE, SUDAH_KEMBALI bila sudah kembali dari tempat magang, Menunggu laporan atau Laporan diterima, nilai ujian laporan magang yang tidak lulus juga, BEFORE_PREVIOUS_MAGANG bila sebelum magang terakhirnya berakhir, PERIOD_DATE bila sebelum statusnya sekarang dimulai)' },
    400: errors('Dosen pembimbing bukan dosen aktif (NOT_A_LECTURER)'),
    ...authErrors,
    404: errors('Mitra (tempat magang) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const returnRoute = createRoute({
  ...common,
  method: 'post',
  path: '/return',
  request: { body: { content: json(MagangReturnBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Magang kembali dari tempat magang (magangnya berakhir Kembali) dan menjadi In house pada hari itu; yang lain dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG, atau TANGGAL_KEMBALI bila sebelum tempat sekarang dimulai)' },
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const moveRoute = createRoute({
  ...common,
  method: 'post',
  path: '/move',
  request: { body: { content: json(MagangMoveBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Magang pindah ke tempat magang baru pada hari itu dan tetap Magang dengan dosen pembimbing yang sama; yang lain dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG, TEMPAT_SAMA, TANGGAL_PINDAH bila tidak setelah awal tempat sekarang)' },
    ...authErrors,
    404: errors('Mitra (tempat magang) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const supervisorRoute = createRoute({
  ...common,
  method: 'post',
  path: '/supervisor',
  request: { body: { content: json(MagangSupervisorBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Dosen pembimbing magang yang berjalan diganti; nilai Pembimbing ujian laporan magangnya dikosongkan. Dilewati dan disebut di skipped: mahasiswa yang bukan Magang (TIDAK_SEDANG_MAGANG) atau dosen yang sudah menjadi penguji ujian laporan magangnya (DOSEN_SAMA); yang sudah dibimbing dosen itu tidak berubah, tidak dihitung dan tidak dilewati' },
    400: errors('Dosen pembimbing bukan dosen aktif (NOT_A_LECTURER)'),
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const undoRoute = createRoute({
  ...common,
  method: 'post',
  path: '/undo',
  request: { body: { content: json(MagangUndoBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Langkah magang terakhir diurungkan: mulai (magangnya dihapus, kembali ke status sebelumnya), pindah (tempat terbaru dihapus), kembali atau berhenti (magangnya dibuka lagi, kembali Magang sejak Mulai). Dilewati dan disebut di skipped: langkah terakhirnya lain (LANGKAH_BERUBAH), magang dari impor (MAGANG_DARI_IMPOR), nilai ujian laporan magangnya sudah diisi (NILAI_ADA), dosen pembimbing magang yang dibuka lagi tidak aktif dan tidak ada pengganti (PEMBIMBING_TIDAK_AKTIF), pengganti yang sudah menjadi penguji ujian laporan magangnya (DOSEN_SAMA), atau mahasiswa yang Keluar dan datanya yang lain sedang aktif (ANOTHER_PROFILE_ACTIVE)' },
    400: errors('Dosen pembimbing pengganti bukan dosen aktif (NOT_A_LECTURER)'),
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const fixPlaceRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/places/{id}',
  request: { params: IdParam, body: { content: json(MagangPlaceFix), required: true } },
  responses: {
    204: { description: 'Tempat magang diperbaiki; tanggal Magang ikut berubah bila tempat pertama yang diubah' },
    400: errors('Tanggal tidak di antara tempat sebelum dan sesudahnya, atau setelah magangnya berakhir (PLACE_DATE_ORDER), tempat magang sama dengan tempat sebelum atau sesudahnya (TEMPAT_SAMA), atau tanggal Magang keluar dari urutan statusnya (PERIOD_DATE)'),
    ...authErrors,
    404: errors('Tempat magang atau mitra tidak ditemukan'),
    409: errors('Mahasiswa sudah Lulus atau Naik program (MAGANG_LOCKED)'),
    422: errors('Data tidak valid'),
  },
})

const fixRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(MagangFix), required: true } },
  responses: {
    204: { description: 'Magang yang sudah berakhir diperbaiki; tanggal status yang dimulai oleh akhir magang itu ikut berubah' },
    400: errors('Magang masih berjalan: belum ada tanggal berakhir (NO_END_DATE) atau dosen pembimbingnya diganti lewat Ganti dosen pembimbing (USE_GANTI_DOSEN); berakhir sebelum tempat terakhirnya dimulai (BEFORE_MAGANG_START) atau setelah laporannya diterima (LAPORAN_BEFORE_END); tanggal status keluar dari urutannya (PERIOD_DATE); bukan dosen (NOT_A_LECTURER); tanggal berhenti magang yang dihentikan Cuti atau Keluar diubah lewat Perbaiki di status itu (BERHENTI_DATE)'),
    ...authErrors,
    404: errors('Magang tidak ditemukan'),
    409: errors('Mahasiswa sudah Lulus atau Naik program (MAGANG_LOCKED), atau dosen pembimbing baru sudah menjadi penguji ujian laporan magangnya (DOSEN_SAMA), atau Pembimbing sudah mengisi nilai ujian laporan magang (NILAI_ADA)'),
    422: errors('Data tidak valid'),
  },
})


export const magangRoutes = createRouter()
  .openapi(laporanPreviewRoute, async (c) => c.json(await previewLaporan(c.req.valid('query').studentProfileId), 200))
  .openapi(laporanRoute, async (c) => c.json(await uploadLaporan(c.req.valid('form'), actorOf(c)), 200))
  .openapi(nilaiRoute, async (c) => c.json(await saveGrade(c.req.valid('json'), actorOf(c)), 200))
  .openapi(tugasAkhirRoute, async (c) => c.json(await uploadTugasAkhir(c.req.valid('form'), actorOf(c)), 200))
  .openapi(tugasAkhirUndoRoute, async (c) => {
    await undoTugasAkhir(c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })
  .openapi(luluskanRoute, async (c) => c.json(await luluskan(c.req.valid('json').target, actorOf(c)), 200))
  .openapi(laporanUndoRoute, async (c) => {
    await undoLaporan(c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })
  .openapi(lulusUndoRoute, async (c) => {
    return c.json(await undoLulus(c.req.valid('json'), actorOf(c)), 200)
  })
  .openapi(startRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await startMagang(target, input, actorOf(c)), 200)
  })
  .openapi(returnRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await returnMagang(target, input, actorOf(c)), 200)
  })
  .openapi(moveRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await moveMagang(target, input, actorOf(c)), 200)
  })
  .openapi(supervisorRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await changeSupervisor(target, input, actorOf(c)), 200)
  })
  .openapi(undoRoute, async (c) => c.json(await undoMagangStep(c.req.valid('json'), actorOf(c)), 200))
  .openapi(fixPlaceRoute, async (c) => {
    await fixMagangPlace(c.req.valid('param').id, c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })
  .openapi(fixRoute, async (c) => {
    await fixMagang(c.req.valid('param').id, c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })
  .route('/nilai', importRoutes({
    tag: 'magang',
    middleware: allow('staf_akademik'),
    columns: NILAI_COLUMNS,
    templateFilename: 'template-nilai-ujian.xlsx',
    returns: 'summary',
    run: importNilai,
  }))

// The Magang card on Beranda (SAK-109)
const myMagangRoute = createRoute({
  tags: ['me'], security, middleware: allow('mahasiswa'),
  method: 'get',
  path: '/magang',
  responses: { 200: { content: json(MyMagang), description: 'Magang mahasiswa ini selama Sedang magang atau Menunggu laporan: tempat magang dan sejak kapan, mulai, kembali, dosen pembimbing (kartu Magang di Beranda)' }, ...authErrors },
})

const myNilaiStudentsRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/nilai-students',
  request: { query: PaginationQuery },
  responses: { 200: { content: json(pageSchema(NilaiStudent).extend({ toGrade: z.number().int() }).openapi('NilaiStudentPage')), description: 'Ujian yang dinilai dosen ini, satu baris per mahasiswa per ujian, untuk mahasiswa In house yang sudah kembali dari tempat magang: ujian laporan magang (Pembimbing selalu, Penguji 1 dan 2 setelah laporan akhirnya diterima) dan tugas akhir D3 (ketiga dosen setelah tugas akhirnya diterima). Berisi perannya, bobot dan nilai aspek perannya sendiri dan hasilnya, serta rata-rata ujian setelah ketiga dosen lengkap (done dari 3); yang belum lengkap diisi dosen ini lebih dulu' }, ...authErrors, 422: errors('Data tidak valid') },
})

const myNilaiRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'patch',
  path: '/nilai',
  request: { body: { content: json(DosenGradeBody), required: true } },
  responses: {
    200: { content: json(DosenExamNilai), description: 'Nilai aspek peran dosen ini di ujian itu disimpan (sebagai Pembimbing, Penguji 1 atau Penguji 2, dari siapa dia di ujian itu); yang tidak dikirim tidak berubah, null mengosongkan. Jawabannya hanya nilainya sendiri, bobot perannya, hasilnya, dan rata-rata ujian setelah ketiga dosen lengkap' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan, atau dosen ini bukan penilai ujian itu'),
    409: errors('Sudah Lulus atau Naik program (NILAI_TERKUNCI), magang terakhirnya belum Kembali (MAGANG_BELUM_KEMBALI), nilai tanpa laporan (LAPORAN_BELUM_ADA) atau tanpa tugas akhir (TUGAS_AKHIR_BELUM_ADA), atau nilai yang diubah baru disimpan orang lain sejak `before` dimuat (NILAI_BERUBAH)'),
    422: errors('Data tidak valid, atau aspek milik peran lain (ASPEK_SALAH)'),
  },
})

const myNilaiDocumentRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'get',
  path: '/nilai-students/{id}/{doc}',
  request: { params: z.object({ id: z.uuid(), doc: z.enum(NILAI_DOCUMENTS) }) },
  responses: { ...authErrors, ...pdfResponses('PDF laporan akhir atau tugas akhir mahasiswa di halaman Nilai dosen ini', 'Dokumen tidak ada atau mahasiswanya tidak dinilai dosen ini') },
})

// Mounted under /me beside the student routes, so the dosen's own page keeps one prefix
export const magangMeRoutes = createRouter()
  .openapi(myMagangRoute, async (c) => c.json(await myMagang(c.get('user').id), 200))
  .openapi(myNilaiStudentsRoute, async (c) => c.json(await nilaiStudentsOf(c.get('user').id, c.req.valid('query')), 200))
  .openapi(myNilaiDocumentRoute, async (c) => pdfDownload(c, await nilaiDocumentOf(c.get('user').id, c.req.valid('param').id, c.req.valid('param').doc)))
  .openapi(myNilaiRoute, async (c) => c.json(await saveDosenGrade(c.req.valid('json'), actorOf(c), c.get('user').id), 200))
