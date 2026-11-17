import type { MiddlewareHandler } from 'hono'
import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { uploadLimit } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import type { AppEnv } from '../../types.ts'
import { allow, requireAuth } from '../auth/middleware.ts'
import { ActionResult, CandidateAction, Reason, applyAction, removeCandidate, restoreCandidate } from './actions.ts'
import { CancelLulusBody, Candidate, cancelLulus, exportCandidates, listCandidates, listWaiting, uploadLaporan } from './candidates.ts'
import { ClosePreview, CloseResult, closeRound, previewClose } from './close.ts'
import { MyGraduation, myGraduation } from './me.ts'
import { RoundInput, RoundList, RoundSummary, RoundUpdated, createRound, listRounds, updateRound } from './rounds.ts'
import { GraduationStatus } from './status.ts'

// Wisuda is Staf Akademik's work
const common = { tags: ['graduation'], security, middleware: allow('staf_akademik') }

const listRoundsRoute = createRoute({
  ...common,
  method: 'get',
  path: '/',
  responses: { 200: { content: json(RoundList), description: 'Gelombang wisuda, yang terbuka dulu, dan jumlah mahasiswa yang menunggu gelombang berikutnya' }, ...authErrors },
})

const createRoundRoute = createRoute({
  ...common,
  method: 'post',
  path: '/',
  request: { body: { content: json(RoundInput), required: true } },
  responses: {
    201: { content: json(RoundSummary), description: 'Gelombang dibuka; mahasiswa yang menunggu masuk ke dalamnya' },
    ...authErrors,
    409: errors('Masih ada gelombang yang belum ditutup, atau nama gelombang sudah dipakai'),
    422: errors('Data tidak valid'),
  },
})

const updateRoundRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(RoundInput.partial()), required: true } },
  responses: {
    200: { content: json(RoundUpdated), description: 'Gelombang diperbarui; joined: berapa mahasiswa yang menunggu masuk gelombang ini karena batas bayarnya dimundurkan' },
    ...authErrors,
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup, atau nama gelombang sudah dipakai'),
    422: errors('Data tidak valid'),
  },
})

const roundCandidatesRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/candidates',
  request: { params: IdParam },
  responses: { 200: { content: json(z.array(Candidate)), description: 'Mahasiswa di gelombang ini, urut NIM' }, ...authErrors, 404: errors('Gelombang tidak ditemukan') },
})

const closeRoundRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/close',
  request: { params: IdParam },
  responses: {
    200: { content: json(CloseResult), description: 'Gelombang ditutup: Wisuda menjadi Sudah diwisuda, Tidak ikut menunggu gelombang berikutnya, dan mahasiswa yang belum punya Status alumni menjadi Alumni' },
    ...authErrors,
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup, atau belum bisa ditutup; details.pending dan details.unpaidTuition berisi nama mahasiswanya'),
  },
})

const closePreviewRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/close-preview',
  request: { params: IdParam },
  responses: {
    200: { content: json(ClosePreview), description: 'Yang akan terjadi saat gelombang ditutup, sebelum dikonfirmasi' },
    ...authErrors,
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup'),
  },
})

const exportRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/export',
  request: { params: IdParam, query: z.object({ status: GraduationStatus.optional(), search: z.string().max(200).optional() }) },
  responses: { 200: { content: xlsxContent, description: 'Excel daftar mahasiswa di gelombang ini, sesuai filter status dan pencarian (NIM atau nama)' }, ...authErrors, 404: errors('Gelombang tidak ditemukan') },
})

const uploadRoute = createRoute({
  ...common,
  middleware: [...allow('staf_akademik'), uploadLimit] as MiddlewareHandler<AppEnv>[],
  method: 'post',
  path: '/',
  request: {
    body: {
      content: { 'multipart/form-data': { schema: z.object({ studentProfileId: z.uuid(), file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }) }) } },
      required: true,
    },
  },
  responses: {
    201: { content: json(Candidate), description: 'Laporan diunggah; mahasiswa masuk gelombang yang terbuka, atau menunggu gelombang berikutnya' },
    ...authErrors,
    404: errors('Mahasiswa tidak ditemukan'),
    400: errors('Magangnya akan berakhir sebelum tempat magang terakhirnya dimulai (BEFORE_MAGANG_START)'),
    409: errors('Mahasiswa ini sudah diwisuda, statusnya bukan Training atau In house (NOT_STUDYING), magangnya belum selesai (MAGANG_REQUIRED), atau biaya kuliahnya belum lunas (TUITION_UNPAID)'),
    413: errors('File lebih dari 10 MB'),
    415: errors('Laporan harus berupa PDF'),
    422: errors('Data tidak valid'),
    502: errors('Google Drive tidak bisa dihubungi'),
    503: errors('Google Drive belum diatur, aksesnya perlu diatur ulang, atau penyimpanannya penuh'),
  },
})

const waitingRoute = createRoute({
  ...common,
  method: 'get',
  path: '/waiting',
  responses: { 200: { content: json(z.array(Candidate)), description: 'Mahasiswa yang menunggu gelombang berikutnya, urut NIM' }, ...authErrors },
})

const actionRoute = createRoute({
  ...common,
  method: 'post',
  path: '/actions',
  request: { body: { content: json(CandidateAction), required: true } },
  responses: { 200: { content: json(ActionResult), description: 'Jumlah yang berubah, dan yang dilewati beserta alasannya' }, ...authErrors, 422: errors('Data tidak valid') },
})

const removeRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/remove',
  request: { params: IdParam, body: { content: json(z.object({ reason: Reason }).strict()), required: true } },
  responses: {
    204: { description: 'Mahasiswa dikeluarkan dari wisuda' },
    ...authErrors,
    404: errors('Data wisuda mahasiswa tidak ditemukan'),
    409: errors('Mahasiswa ini sudah diwisuda'),
    422: errors('Data tidak valid'),
  },
})

const cancelLulusRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cancel-lulus',
  request: { body: { content: json(CancelLulusBody), required: true } },
  responses: {
    204: { description: 'Mahasiswa kembali ke tempatnya semula dengan tanggal sejaknya: Training dengan magang yang dibuka lagi, atau In house bila magangnya sudah selesai sebelum laporan. Data wisudanya dihapus dan laporannya dibuang dari Drive' },
    ...authErrors,
    400: errors('Pembimbing magang yang dibuka lagi sudah bukan dosen aktif (NOT_A_LECTURER)'),
    404: errors('Mahasiswa tidak ditemukan'),
    409: errors('Lulus tidak bisa dibatalkan (LULUS_LOCKED), mahasiswa sudah lanjut ke program berikutnya (HAS_LATER_PROGRAM), atau sudah punya data lain yang aktif'),
    422: errors('Data tidak valid'),
  },
})

const cancelRemovalRoute = createRoute({
  ...common,
  method: 'post',
  path: '/cancel-removal',
  request: { body: { content: json(z.object({ studentProfileId: z.uuid() }).strict()), required: true } },
  responses: {
    204: { description: 'Keluar wisuda dibatalkan: mahasiswa kembali Bisa wisuda, di gelombang yang terbuka atau menunggu gelombang berikutnya' },
    ...authErrors,
    404: errors('Data wisuda mahasiswa tidak ditemukan'),
    409: errors('Mahasiswa ini tidak berstatus Keluar wisuda'),
    422: errors('Data tidak valid'),
  },
})

// The student's own wisuda, for the portal card; any signed-in user, who only ever sees their own
const myGraduationRoute = createRoute({
  tags: ['graduation'],
  security,
  middleware: [...requireAuth] as const,
  method: 'get',
  path: '/graduation',
  responses: { 200: { content: json(MyGraduation.nullable()), description: 'Wisuda mahasiswa yang masuk, atau null sebelum ada laporan' }, ...authErrors },
})

export const graduationMeRoutes = createRouter().openapi(myGraduationRoute, async (c) => c.json(await myGraduation(c.get('user').id), 200))

export const graduationCandidateRoutes = createRouter()
  .openapi(waitingRoute, async (c) => c.json(await listWaiting(), 200))
  .openapi(actionRoute, async (c) => c.json(await applyAction(c.req.valid('json'), actorOf(c)), 200))
  .openapi(removeRoute, async (c) => {
    await removeCandidate(c.req.valid('param').id, c.req.valid('json').reason, actorOf(c))
    return c.body(null, 204)
  })
  .openapi(cancelLulusRoute, async (c) => {
    await cancelLulus(c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })
  .openapi(cancelRemovalRoute, async (c) => {
    await restoreCandidate(c.req.valid('json').studentProfileId, actorOf(c))
    return c.body(null, 204)
  })
  .openapi(uploadRoute, async (c) => {
    const { studentProfileId, file } = c.req.valid('form')
    return c.json(await uploadLaporan({ studentProfileId, file }, actorOf(c)), 201)
  })

export const graduationRoundRoutes = createRouter()
  .openapi(listRoundsRoute, async (c) => c.json(await listRounds(), 200))
  .openapi(createRoundRoute, async (c) => c.json(await createRound(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoundRoute, async (c) => c.json(await updateRound(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(roundCandidatesRoute, async (c) => c.json(await listCandidates(c.req.valid('param').id), 200))
  .openapi(closeRoundRoute, async (c) => c.json(await closeRound(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(closePreviewRoute, async (c) => c.json(await previewClose(c.req.valid('param').id), 200))
  .openapi(exportRoute, async (c) => xlsxResponse(c, await exportCandidates(c.req.valid('param').id, c.req.valid('query'), actorOf(c)), 'daftar-wisuda.xlsx') as never)
