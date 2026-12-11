import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { ClosePreview, closePreview } from '../offerings/nilai.ts'
import { termKindEnum } from './schema.ts'
import { TERM_SORTS, Term, activateTerm, closeTerm, createTerm, deleteTerm, listTerms, reopenTerm, updateTermDates } from './service.ts'

const common = { tags: ['terms'], security }

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: { query: PaginationQuery.extend(sortQuery(TERM_SORTS)) },
  responses: { 200: { content: json(pageSchema(Term).openapi('TermPage')), description: 'Semester, terbaru lebih dulu' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createTermRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: { body: { content: json(z.object({ academicYear: z.number().int().min(2000).max(2100), kind: z.enum(termKindEnum.enumValues), startsOn: z.iso.date(), endsOn: z.iso.date() })), required: true } },
  responses: { 201: { content: json(Term), description: 'Semester dibuat' }, ...authErrors, 400: errors('Tanggal selesai tidak setelah tanggal mulai, lebih dari setahun, tahun tanggal mulai bukan tahun semester ini, atau bertumpuk dengan semester lain (TERM_DATES)'), 409: errors('Semester ini sudah ada (TERM_EXISTS), atau lebih lama dari semester yang sudah berjalan (TERM_OLDER)'), 422: errors('Data tidak valid') },
})

const activateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/activate',
  request: { params: IdParam },
  responses: { 200: { content: json(Term), description: 'Semester dimulai; semester sebelumnya ditutup' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 409: errors('Semester sebelumnya belum ditutup (TERM_NOT_CLOSED), sudah lewat (TERM_CLOSED) atau lebih lama dari yang sudah berjalan (TERM_OLDER)'), 422: errors('Data tidak valid') },
})

const closeRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/{id}/close',
  request: { params: IdParam },
  responses: { 200: { content: json(Term), description: 'Semester ditutup; kelas kuliah dan mahasiswanya terkunci' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 409: errors('Bukan semester yang sedang berjalan (TERM_NOT_ACTIVE)'), 422: errors('Data tidak valid') },
})

const reopenRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem'),
  method: 'post',
  path: '/{id}/reopen',
  request: { params: IdParam },
  responses: { 200: { content: json(Term), description: 'Semester dibuka lagi (Tutup yang terlalu awal dibatalkan)' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 409: errors('Bukan semester yang sedang berjalan (TERM_NOT_ACTIVE), atau kelas mahasiswa berubah sejak ditutup (KELAS_BERUBAH; details.nims)'), 422: errors('Data tidak valid') },
})

const closePreviewRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'get',
  path: '/{id}/close-preview',
  request: { params: IdParam },
  responses: { 200: { content: json(ClosePreview), description: 'Kelas kuliah semester ini yang nilainya belum lengkap, per kelas lalu mata kuliah' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 422: errors('Data tidak valid') },
})

const updateDatesRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(z.object({ startsOn: z.iso.date(), endsOn: z.iso.date() })), required: true } },
  responses: { 200: { content: json(Term), description: 'Tanggal semester diubah' }, ...authErrors, 400: errors('Tanggal selesai tidak setelah tanggal mulai, lebih dari setahun, tahun tanggal mulai bukan tahun semester ini, atau bertumpuk dengan semester lain (TERM_DATES); atau tanggal mulai semester yang sudah berjalan diundur melewati hari ini, pertemuan yang sudah lewat atau pertemuan yang sudah ada absensinya, atau dimajukan sebelum hari ini (TERM_STARTED)'), 404: errors('Semester tidak ditemukan'), 409: errors('Semester sudah lewat (TERM_CLOSED)'), 422: errors('Data tidak valid') },
})

const deleteRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    204: { description: 'Semester yang belum pernah dimulai dihapus, dan kelas kuliahnya ikut terhapus bila semuanya dibatalkan dan tanpa absensi atau nilai' },
    400: errors('Semester aktif tidak dapat dihapus'),
    ...authErrors,
    404: errors('Semester tidak ditemukan'),
    409: errors('Semester sudah pernah dimulai, atau memiliki kelas kuliah yang tidak bisa ikut dihapus (TERM_IN_USE)'),
    422: errors('Data tidak valid'),
  },
})

export const termRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listTerms(c.req.valid('query')), 200))
  .openapi(createTermRoute, async (c) => c.json(await createTerm(c.req.valid('json'), actorOf(c)), 201))
  .openapi(activateRoute, async (c) => c.json(await activateTerm(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(closeRoute, async (c) => c.json(await closeTerm(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(reopenRoute, async (c) => c.json(await reopenTerm(c.req.valid('param').id, actorOf(c)), 200))
  .openapi(closePreviewRoute, async (c) => c.json(await closePreview(c.req.valid('param').id), 200))
  .openapi(updateDatesRoute, async (c) => c.json(await updateTermDates(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(deleteRoute, async (c) => {
    await deleteTerm(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
