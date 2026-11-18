import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { StatusSince } from '../../lib/fields.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import { BulkTarget } from '../students/bulk.ts'
import { MagangBulkResult, changeSupervisor, fixMagang, fixMagangPlace, moveMagang, returnMagang, startMagang, undoMagangStep } from './service.ts'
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

const Ids = z.array(z.uuid()).min(1).max(2000).refine((ids) => new Set(ids).size === ids.length, 'Id tidak boleh ganda')

// A dosen moves their own students only: ids of anyone else are dropped without a word
export const SupervisedMoveBody = z.object({
  ids: Ids,
  ojtPartnerId: z.uuid(),
  on: StatusSince.optional(),
}).strict().openapi('SupervisedMoveBody')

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
  // Kembali or Berhenti: not before the last place began
  endedOn: StatusSince.optional(),
  // Any dosen, switched off since or not; a running magang's dosen changes only through Ganti dosen pembimbing
  supervisorId: z.uuid().optional(),
}).strict().openapi('MagangFix')

const common = { tags: ['magang'], security, middleware: allow('staf_akademik') }

const startRoute = createRoute({
  ...common,
  method: 'post',
  path: '/start',
  request: { body: { content: json(MagangStartBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa In house (Belum magang atau Menunggu laporan) mulai magang dan menjadi Training sejak hari Mulai; yang lain dilewati dan disebut di skipped (BUKAN_IN_HOUSE, BEFORE_PREVIOUS_MAGANG bila sebelum magang terakhirnya berakhir, PERIOD_DATE bila sebelum statusnya sekarang dimulai)' },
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
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Training kembali dari tempat magang (magangnya berakhir Kembali) dan menjadi In house pada hari itu; yang lain dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG, atau TANGGAL_KEMBALI bila sebelum tempat sekarang dimulai)' },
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
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Training pindah ke tempat magang baru pada hari itu dan tetap Training dengan dosen pembimbing yang sama; yang lain dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG, TEMPAT_SAMA, TANGGAL_PINDAH bila tidak setelah awal tempat sekarang)' },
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
    200: { content: json(MagangBulkResult), description: 'Dosen pembimbing magang yang berjalan diganti; mahasiswa yang bukan Training dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG); yang sudah dibimbing dosen itu tidak berubah, tidak dihitung dan tidak dilewati' },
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
    200: { content: json(MagangBulkResult), description: 'Langkah magang terakhir diurungkan: mulai (magangnya dihapus, kembali ke status sebelumnya), pindah (tempat terbaru dihapus), kembali atau berhenti (magangnya dibuka lagi, kembali Training sejak Mulai). Dilewati dan disebut di skipped: langkah terakhirnya lain (LANGKAH_BERUBAH), magang dari impor (MAGANG_DARI_IMPOR), atau dosen pembimbing magang yang dibuka lagi tidak aktif dan tidak ada pengganti (PEMBIMBING_TIDAK_AKTIF)' },
    400: errors('Dosen pembimbing pengganti bukan dosen aktif (NOT_A_LECTURER)'),
    ...authErrors,
    409: errors('Kembali Training dari Keluar padahal data lain mahasiswa itu berstatus In house, Training atau Cuti (ANOTHER_PROFILE_ACTIVE); tidak ada yang diubah'),
    422: errors('Data tidak valid'),
  },
})

const fixPlaceRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/places/{id}',
  request: { params: IdParam, body: { content: json(MagangPlaceFix), required: true } },
  responses: {
    204: { description: 'Tempat magang diperbaiki; tanggal Training ikut berubah bila tempat pertama yang diubah' },
    400: errors('Tanggal tidak di antara tempat sebelum dan sesudahnya, atau setelah magangnya berakhir (PLACE_DATE_ORDER), tempat magang sama dengan tempat sebelum atau sesudahnya (TEMPAT_SAMA), atau tanggal Training keluar dari urutan statusnya (PERIOD_DATE)'),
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
    400: errors('Magang masih berjalan: belum ada tanggal berakhir (NO_END_DATE) atau dosen pembimbingnya diganti lewat Ganti dosen pembimbing (USE_GANTI_DOSEN); berakhir sebelum tempat terakhirnya dimulai (BEFORE_MAGANG_START); tanggal status keluar dari urutannya (PERIOD_DATE); bukan dosen (NOT_A_LECTURER)'),
    ...authErrors,
    404: errors('Magang tidak ditemukan'),
    409: errors('Mahasiswa sudah Lulus atau Naik program (MAGANG_LOCKED)'),
    422: errors('Data tidak valid'),
  },
})

const supervisedMoveRoute = createRoute({
  tags: ['me'], security, middleware: allow('dosen'),
  method: 'post',
  path: '/supervised-students/move',
  request: { body: { content: json(SupervisedMoveBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Training bimbingan dosen ini pindah ke tempat magang baru; mahasiswa lain (bukan bimbingannya atau bukan Training) dilewati tanpa disebut, kecuali tempat sama atau tanggal tidak setelah awal tempat sekarang' },
    ...authErrors,
    404: errors('Mitra (tempat magang) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const magangRoutes = createRouter()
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

// Mounted under /me beside the student routes, so the dosen's own page keeps one prefix
export const magangMeRoutes = createRouter()
  .openapi(supervisedMoveRoute, async (c) => {
    const { ids, ...input } = c.req.valid('json')
    return c.json(await moveMagang({ ids }, input, actorOf(c), c.get('user').id), 200)
  })
