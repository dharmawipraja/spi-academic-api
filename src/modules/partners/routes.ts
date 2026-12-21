import type { MiddlewareHandler } from 'hono'
import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Address, Name, PicName } from '../../lib/fields.ts'
import { uploadLimit } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { pdfDownload, pdfResponses } from '../../lib/pdf-download.ts'
import { actorOf } from '../../lib/request.ts'
import type { AppEnv } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { partnerTypeEnum } from './schema.ts'
import { PARTNER_SORTS, Partner, PartnerListItem, PartnerOption, createPartner, listPartnerOptions, listPartners, mouOf, updatePartner, uploadMou } from './service.ts'

// The module is Staf Akademik's, apart from the names a dosen picks a Tempat magang from
const common = { tags: ['partners'], security, middleware: allow('staf_akademik') }
const Fields = z.object({ name: Name, type: z.enum(partnerTypeEnum.enumValues), startDate: z.iso.date(), endDate: z.iso.date(), address: Address.optional(), picName: PicName.optional() }).strict()
const Search = PaginationQuery.extend({ search: z.string().max(200).optional() })
const TERM = 'Tanggal berakhir sebelum tanggal mulai'

const listRoute = createRoute({
  ...common,
  // Pimpinan reads Mitra (owner, 2026-11-30); adding, changing and the MoU upload stay Staf Akademik's
  middleware: allow('staf_akademik', 'pimpinan'),
  method: 'get',
  path: '/',
  request: { query: Search.extend(sortQuery(PARTNER_SORTS)) },
  responses: { 200: { content: json(pageSchema(PartnerListItem).openapi('PartnerPage')), description: 'Daftar mitra, urut nama, dengan jumlah magang yang berjalan; search mencari nama' }, ...authErrors, 422: errors('Data tidak valid') },
})

const mouDownloadRoute = createRoute({
  ...common,
  // Whoever reads Mitra; the file comes through the app, so the Drive folder needs no sharing
  middleware: allow('staf_akademik', 'pimpinan'),
  method: 'get',
  path: '/{id}/mou',
  request: { params: IdParam },
  responses: { ...authErrors, ...pdfResponses('PDF dokumen MoU mitra', 'Mitra tidak ditemukan atau MoU-nya belum diunggah') },
})

const optionsRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik', 'dosen'),
  method: 'get',
  path: '/options',
  request: { query: Search },
  responses: { 200: { content: json(pageSchema(PartnerOption).openapi('PartnerOptionPage')), description: 'Nama, jenis dan akhir MoU (bila sudah lewat) mitra, urut nama, untuk pilihan Tempat magang; search mencari nama' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createPartnerRoute = createRoute({
  ...common,
  method: 'post',
  path: '/',
  request: { body: { content: json(Fields), required: true } },
  responses: { 201: { content: json(Partner), description: 'Mitra dibuat' }, 400: errors(TERM), 409: errors('Nama mitra sudah dipakai'), ...authErrors, 422: errors('Data tidak valid') },
})

const updateRoute = createRoute({
  ...common,
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(Fields.partial()), required: true } },
  responses: { 200: { content: json(Partner), description: 'Mitra diperbarui' }, 400: errors(TERM), ...authErrors, 404: errors('Mitra tidak ditemukan'), 409: errors('Nama mitra sudah dipakai'), 422: errors('Data tidak valid') },
})

const mouRoute = createRoute({
  ...common,
  middleware: [...allow('staf_akademik'), uploadLimit] as MiddlewareHandler<AppEnv>[],
  method: 'post',
  path: '/{id}/mou',
  request: {
    params: IdParam,
    body: { content: { 'multipart/form-data': { schema: z.object({ file: z.instanceof(File).openapi({ type: 'string', format: 'binary' }) }) } }, required: true },
  },
  responses: {
    200: { content: json(Partner), description: 'Dokumen MoU diunggah ke Google Drive; yang lama, bila ada, dipindah ke sampah Drive' },
    ...authErrors,
    404: errors('Mitra tidak ditemukan'),
    413: errors('File lebih dari 10 MB'),
    415: errors('Dokumen MoU harus berupa PDF'),
    422: errors('Data tidak valid'),
    502: errors('Google Drive tidak bisa dihubungi'),
    503: errors('Google Drive belum diatur, aksesnya perlu diatur ulang, atau penyimpanannya penuh'),
  },
})

export const partnerRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listPartners(c.req.valid('query')), 200))
  .openapi(optionsRoute, async (c) => c.json(await listPartnerOptions(c.req.valid('query')), 200))
  .openapi(mouDownloadRoute, async (c) => pdfDownload(c, await mouOf(c.req.valid('param').id)))
  .openapi(createPartnerRoute, async (c) => c.json(await createPartner(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updatePartner(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(mouRoute, async (c) => c.json(await uploadMou(c.req.valid('param').id, c.req.valid('form').file, actorOf(c)), 200))
