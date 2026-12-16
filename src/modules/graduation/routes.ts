import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { IdParam, authErrors, errors, json, security, xlsxContent } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { xlsxResponse } from '../../lib/spreadsheet.ts'
import { allow, requireAuth } from '../auth/middleware.ts'
import { ActionResult, CandidateAction, UndoBody, applyAction, undoActions } from './actions.ts'
import { AttendanceFixBody, AttendanceSheet, CloseBody, CloseResult, attendanceSheet, closeRound, fixAttendance } from './attendance.ts'
import { CANDIDATE_SORTS, Candidate, ExportWord, exportCandidates, exportWaiting, listBatal, listCandidates, listWaiting } from './candidates.ts'

// The Wisuda page's search box and sort, so a download matches the screen (SAK-101)
const ListOrderQuery = z.object({ search: z.string().max(200).optional(), sort: z.enum(CANDIDATE_SORTS).optional(), dir: z.enum(['asc', 'desc']).optional() })
import { MyGraduation, myGraduation } from './my-graduation.ts'
import { RoundDeleted, RoundInput, RoundList, RoundSummary, RoundUpdated, createRound, deleteRound, listRounds, updateRound } from './rounds.ts'

// Wisuda is Staf Akademik's work
const common = { tags: ['graduation'], security, middleware: allow('staf_akademik') }

const listRoundsRoute = createRoute({
  ...common,
  method: 'get',
  path: '/',
  responses: { 200: { content: json(RoundList), description: 'Gelombang wisuda, yang terbuka dulu, dan jumlah mahasiswa yang menunggu gelombang wisuda berikutnya' }, ...authErrors },
})

const createRoundRoute = createRoute({
  ...common,
  method: 'post',
  path: '/',
  request: { body: { content: json(RoundInput), required: true } },
  responses: {
    201: { content: json(RoundSummary), description: 'Gelombang dibuka; mahasiswa yang menunggu masuk ke dalamnya' },
    ...authErrors,
    400: errors('Tanggal upacara sebelum Pendaftaran tutup (CEREMONY_BEFORE_REGISTRATION)'),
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
    200: { content: json(RoundUpdated), description: 'Gelombang diperbarui; joined: berapa mahasiswa yang menunggu masuk gelombang ini karena Pendaftaran tutupnya dimundurkan' },
    ...authErrors,
    400: errors('Tanggal upacara sebelum Pendaftaran tutup (CEREMONY_BEFORE_REGISTRATION)'),
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup, nama gelombang sudah dipakai, atau gelombangnya sudah ditutup dan upacaranya mau dipindah ke hari yang akan datang (CEREMONY_PASSED)'),
    422: errors('Data tidak valid'),
  },
})

const deleteRoundRoute = createRoute({
  ...common,
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    200: { content: json(RoundDeleted), description: 'Gelombang dihapus: returned mahasiswa kembali menunggu (tanda bayarnya tetap), tidakIkutDropped alasan Tidak ikut ikut terhapus' },
    ...authErrors,
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup (ROUND_CLOSED), atau upacaranya sudah lewat (ROUND_CEREMONY_PASSED)'),
  },
})

const roundCandidatesRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/candidates',
  request: { params: IdParam },
  responses: { 200: { content: json(z.array(Candidate)), description: 'Mahasiswa di gelombang ini, urut NIM; gelombang yang sudah ditutup: semua yang pernah di dalamnya, dengan hasilnya (outcome)' }, ...authErrors, 404: errors('Gelombang tidak ditemukan') },
})

const attendanceRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/attendance',
  request: { params: IdParam },
  responses: {
    200: { content: json(AttendanceSheet), description: 'Daftar hadir gelombang yang terbuka (kasir dibaca ulang dulu): siapa yang tercentang dari awal, siapa yang bisa ditandai hadir, dan berapa yang menjadi Alumni saat ditutup' },
    ...authErrors,
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup'),
  },
})

const closeRoundRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/close',
  request: { params: IdParam, body: { content: json(CloseBody), required: true } },
  responses: {
    200: { content: json(CloseResult), description: 'Gelombang ditutup: yang hadir Sudah diwisuda, yang lain menunggu gelombang wisuda berikutnya, dan mahasiswa yang belum punya Status alumni menjadi Alumni' },
    ...authErrors,
    400: errors('Ada mahasiswa yang tidak bisa ditandai hadir (HADIR_NOT_ALLOWED; details.ids)'),
    404: errors('Gelombang tidak ditemukan'),
    409: errors('Gelombang sudah ditutup, upacaranya belum berlangsung (CEREMONY_NOT_PASSED), atau mahasiswa Terdaftar-nya berbeda dari `terdaftar` yang dikirim (KEHADIRAN_BERUBAH)'),
    422: errors('Data tidak valid'),
  },
})

const attendanceFixRoute = createRoute({
  ...common,
  method: 'post',
  path: '/{id}/attendance-fix',
  request: { params: IdParam, body: { content: json(AttendanceFixBody), required: true } },
  responses: {
    204: { description: 'Kehadiran satu mahasiswa dikoreksi' },
    ...authErrors,
    400: errors('Koreksi ini tidak bisa (FIX_NOT_ALLOWED, BIAYA_KULIAH_BELUM_LUNAS, BELUM_BAYAR, BATAL_WISUDA)'),
    404: errors('Gelombang tidak ditemukan, atau mahasiswa ini tidak ada di dalamnya'),
    409: errors('Gelombang belum ditutup (ROUND_NOT_CLOSED), atau gelombang sesudahnya sudah ditutup (LATER_ROUND_CLOSED)'),
    422: errors('Data tidak valid'),
  },
})

const exportRoute = createRoute({
  ...common,
  method: 'get',
  path: '/{id}/export',
  request: { params: IdParam, query: ListOrderQuery.extend({ word: ExportWord.optional() }) },
  responses: { 200: { content: xlsxContent, description: 'Excel daftar mahasiswa di gelombang ini, sesuai filter status dan pencarian (NIM atau nama). Gelombang yang sudah ditutup difilter menurut hasilnya: sudah_diwisuda (Hadir), tidak_hadir atau tidak_ikut, dinamai wisuda-<gelombang>[-<status>].xlsx' }, ...authErrors, 404: errors('Gelombang tidak ditemukan') },
})

const waitingExportRoute = createRoute({
  ...common,
  method: 'get',
  path: '/waiting/export',
  request: { query: ListOrderQuery },
  responses: { 200: { content: xlsxContent, description: 'Excel mahasiswa yang menunggu gelombang wisuda berikutnya, dengan alasannya, sesuai pencarian (NIM atau nama) dan urutan di layar' }, ...authErrors, 422: errors('Data tidak valid') },
})

const waitingRoute = createRoute({
  ...common,
  method: 'get',
  path: '/waiting',
  responses: { 200: { content: json(z.array(Candidate)), description: 'Mahasiswa yang menunggu gelombang wisuda berikutnya, urut NIM' }, ...authErrors },
})

const batalRoute = createRoute({
  ...common,
  method: 'get',
  path: '/batal',
  responses: { 200: { content: json(z.array(Candidate)), description: 'Mahasiswa yang Batal wisuda, urut NIM' }, ...authErrors },
})

const actionRoute = createRoute({
  ...common,
  method: 'post',
  path: '/actions',
  request: { body: { content: json(CandidateAction), required: true } },
  responses: {
    200: { content: json(ActionResult), description: 'Yang berubah (dengan id baris audit untuk Urungkan), dan yang dilewati beserta alasan dan langkah berikutnya' },
    ...authErrors,
    422: errors('Data tidak valid'),
  },
})

const undoRoute = createRoute({
  ...common,
  method: 'post',
  path: '/undo',
  request: { body: { content: json(UndoBody), required: true } },
  responses: {
    200: { content: json(ActionResult), description: 'Urungkan tindakan wisuda: yang dikembalikan (changed dan changedIds menghitung mahasiswa, masing-masing sekali), dan yang dilewati karena datanya sudah berubah sejak itu atau data wisudanya sudah dihapus (id: id data wisudanya; yang dihapus tanpa nama dan NIM). Mahasiswa yang berubah karena satu langkah tidak pernah ikut dilewati karena langkah lain: ia dihitung berubah saja' },
    ...authErrors,
    404: errors('Ada id yang bukan langkah wisuda (LANGKAH_TIDAK_DITEMUKAN); tidak ada yang diubah'),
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
  responses: { 200: { content: json(MyGraduation.nullable()), description: 'Wisuda mahasiswa yang masuk, atau null sebelum laporan akhirnya diterima' }, ...authErrors },
})

export const graduationMeRoutes = createRouter().openapi(myGraduationRoute, async (c) => c.json(await myGraduation(c.get('user').id), 200))

export const graduationCandidateRoutes = createRouter()
  .openapi(waitingRoute, async (c) => c.json(await listWaiting(), 200))
  .openapi(waitingExportRoute, async (c) => xlsxResponse(c, await exportWaiting(c.req.valid('query'), actorOf(c)), 'wisuda-menunggu.xlsx') as never)
  .openapi(batalRoute, async (c) => c.json(await listBatal(), 200))
  .openapi(actionRoute, async (c) => c.json(await applyAction(c.req.valid('json'), actorOf(c)), 200))
  .openapi(undoRoute, async (c) => c.json(await undoActions(c.req.valid('json'), actorOf(c)), 200))

export const graduationRoundRoutes = createRouter()
  .openapi(listRoundsRoute, async (c) => c.json(await listRounds(), 200))
  .openapi(createRoundRoute, async (c) => c.json(await createRound(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoundRoute, async (c) => c.json(await updateRound(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(deleteRoundRoute, async (c) => c.json(await deleteRound(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(roundCandidatesRoute, async (c) => c.json(await listCandidates(c.req.valid('param').id), 200))
  .openapi(attendanceRoute, async (c) => c.json(await attendanceSheet(c.req.valid('param').id), 200))
  .openapi(closeRoundRoute, async (c) => c.json(await closeRound(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(attendanceFixRoute, async (c) => {
    await fixAttendance(c.req.valid('param').id, c.req.valid('json'), actorOf(c))
    return c.body(null, 204)
  })
  .openapi(exportRoute, async (c) => {
    const { bytes, filename } = await exportCandidates(c.req.valid('param').id, c.req.valid('query'), actorOf(c))
    return xlsxResponse(c, bytes, filename) as never
  })
