import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { StatusSince } from '../../lib/fields.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import { BulkTarget } from '../students/bulk.ts'
import { MagangBulkResult, changeSupervisor, finishMagang, fixMagangPlace, moveMagang, startMagang, undoMagangStep } from './service.ts'
import { MagangUndoStep } from './state.ts'

// The bodies live here, not in service.ts: the students module imports the magang service, and BulkTarget (from
// students/bulk.ts) used at load time there would close an import cycle
export const MagangStartBody = z.object({
  target: BulkTarget,
  // Tempat OJT: one of the partners (mitra)
  ojtPartnerId: z.uuid(),
  // An active dosen
  supervisorId: z.uuid(),
  // Mulai magang, a WITA day; today when left out
  since: StatusSince.optional(),
}).strict().openapi('MagangStartBody')

export const MagangFinishBody = z.object({
  target: BulkTarget,
  // Selesai magang, a WITA day; today when left out
  on: StatusSince.optional(),
}).strict().openapi('MagangFinishBody')

// The pembimbing stays (a new one is Ganti pembimbing, ruling R12); a body that sends one is refused, like any unknown field
export const MagangMoveBody = z.object({
  target: BulkTarget,
  // The new Tempat OJT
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

// Batalkan the last magang step of these students; `step` is the one the screen offered, so a student whose last step
// has changed since is skipped (LANGKAH_BERUBAH)
export const MagangUndoBody = z.object({ ids: Ids, step: MagangUndoStep }).strict().openapi('MagangUndoBody')

// Perbaiki one place of a magang: only the fields sent change
export const MagangPlaceFix = z.object({
  // Tempat OJT of this place
  ojtPartnerId: z.uuid().optional(),
  // The day this place began: the magang's Mulai for the first place; after the place before it, before the next
  from: StatusSince.optional(),
  // Selesai or Berhenti of an ended magang, on its last place only
  endedOn: StatusSince.optional(),
  // The magang's pembimbing: an active dosen while the magang runs; on one that has ended, any dosen, switched off or not
  supervisorId: z.uuid().optional(),
}).strict().openapi('MagangPlaceFix')

const common = { tags: ['magang'], security, middleware: allow('staf_akademik') }

const startRoute = createRoute({
  ...common,
  method: 'post',
  path: '/start',
  request: { body: { content: json(MagangStartBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa In house mulai magang dan menjadi Training sejak hari Mulai; yang lain dilewati dan disebut di skipped (BUKAN_IN_HOUSE)' },
    400: errors('Dosen pembimbing bukan dosen aktif (NOT_A_LECTURER)'),
    ...authErrors,
    404: errors('Mitra (tempat OJT) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const finishRoute = createRoute({
  ...common,
  method: 'post',
  path: '/finish',
  request: { body: { content: json(MagangFinishBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Training selesai magang (Selesai) dan kembali In house pada hari itu; yang lain dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG, atau TANGGAL_SELESAI bila sebelum Mulai)' },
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
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Training pindah ke tempat OJT baru pada hari itu dan tetap Training dengan pembimbing yang sama; yang lain dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG, TEMPAT_SAMA, TANGGAL_PINDAH bila tidak setelah awal tempat sekarang)' },
    ...authErrors,
    404: errors('Mitra (tempat OJT) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

const supervisorRoute = createRoute({
  ...common,
  method: 'post',
  path: '/supervisor',
  request: { body: { content: json(MagangSupervisorBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Dosen pembimbing magang yang berjalan diganti; mahasiswa yang bukan Training dilewati dan disebut di skipped (TIDAK_SEDANG_MAGANG); yang sudah dibimbing dosen itu tidak berubah dan tidak dihitung' },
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
    200: { content: json(MagangBulkResult), description: 'Langkah magang terakhir dibatalkan: mulai (magangnya dihapus, kembali In house dengan sejak sebelumnya), pindah (tempat terbaru dihapus), selesai atau berhenti (magangnya dibuka lagi, kembali Training sejak Mulai). Dilewati dan disebut di skipped: langkah terakhirnya lain (LANGKAH_BERUBAH), pembimbing magang yang dibuka lagi bukan dosen aktif (PEMBIMBING_TIDAK_AKTIF), atau kembali dari Keluar padahal data lain mahasiswa itu berstatus In house, Training atau Cuti (PROGRAM_LAIN_AKTIF)' },
    ...authErrors,
    409: errors('Bersamaan dengan pembatalan ini, data lain mahasiswa itu menjadi In house, Training atau Cuti (ANOTHER_PROFILE_ACTIVE); tidak ada yang diubah'),
    422: errors('Data tidak valid'),
  },
})

const fixRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/places/{id}',
  request: { params: IdParam, body: { content: json(MagangPlaceFix), required: true } },
  responses: {
    204: { description: 'Data magang diperbaiki; tanggal status yang bersumber dari tanggal itu ikut berubah' },
    400: errors('Tanggal tempat tidak setelah tempat sebelumnya atau tidak sebelum tempat berikutnya (PLACE_DATE_ORDER), tempat OJT sama dengan tempat sebelum atau sesudahnya (TEMPAT_SAMA), magang berakhir sebelum tempat terakhirnya dimulai (BEFORE_MAGANG_START), tanggal selesai pada tempat yang tidak punya (NO_END_DATE), atau pembimbing bukan dosen aktif untuk magang yang berjalan, atau bukan dosen untuk magang yang sudah berakhir (NOT_A_LECTURER)'),
    ...authErrors,
    404: errors('Tempat magang atau mitra (tempat OJT) tidak ditemukan'),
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
    200: { content: json(MagangBulkResult), description: 'Mahasiswa Training bimbingan dosen ini pindah ke tempat OJT baru; mahasiswa lain (bukan bimbingannya atau bukan Training) dilewati tanpa disebut, kecuali tempat sama atau tanggal tidak setelah awal tempat sekarang' },
    ...authErrors,
    404: errors('Mitra (tempat OJT) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const magangRoutes = createRouter()
  .openapi(startRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await startMagang(target, input, actorOf(c)), 200)
  })
  .openapi(finishRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await finishMagang(target, input, actorOf(c)), 200)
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
  .openapi(fixRoute, async (c) => {
    await fixMagangPlace(c.req.valid('param').id, c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })

// Mounted under /me beside the student routes, so the dosen's own page keeps one prefix
export const magangMeRoutes = createRouter()
  .openapi(supervisedMoveRoute, async (c) => {
    const { ids, ...input } = c.req.valid('json')
    return c.json(await moveMagang({ ids }, input, actorOf(c), c.get('user').id), 200)
  })
