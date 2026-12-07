import { createRoute } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import { Settings, SettingsInput, TakeBackInput, getSettings, takeBackCertificate, updateSettings } from './service.ts'

// Pengaturan is Admin Sistem's (owner, 2026-12-08); Staf Akademik only reads it, for the Dokumen kelulusan card's notice
const common = { tags: ['settings'], security, middleware: allow('admin_sistem') }

const getRoute = createRoute({
  ...common,
  middleware: allow('admin_sistem', 'staf_akademik'),
  method: 'get',
  path: '/',
  responses: { 200: { content: json(Settings), description: 'Pengaturan dokumen kelulusan dan nomor sertifikat' }, ...authErrors },
})

const putRoute = createRoute({
  ...common,
  method: 'put',
  path: '/',
  request: { body: { content: json(SettingsInput), required: true } },
  responses: { 200: { content: json(Settings), description: 'Pengaturan disimpan dan dikonfirmasi' }, ...authErrors, 409: errors('Nomor sertifikat berikutnya sudah dipakai (NOMOR_SERTIFIKAT_TERPAKAI)'), 422: errors('Data tidak valid') },
})

const takeBackRoute = createRoute({
  ...common,
  method: 'post',
  path: '/certificate/take-back',
  request: { body: { content: json(TakeBackInput), required: true } },
  responses: { 200: { content: json(Settings), description: 'Nomor sertifikat tertinggi ditarik kembali; nomor berikutnya kembali ke nomor itu' }, ...authErrors, 409: errors('Belum ada nomor sertifikat yang diberikan (TIDAK_ADA_NOMOR), atau nomor terakhir bukan lagi nomor yang dikirim (NOMOR_TERAKHIR_BERUBAH)'), 422: errors('Data tidak valid') },
})

export const settingsRoutes = createRouter()
  .openapi(getRoute, async (c) => c.json(await getSettings(), 200))
  .openapi(putRoute, async (c) => c.json(await updateSettings(c.req.valid('json'), actorOf(c)), 200))
  .openapi(takeBackRoute, async (c) => c.json(await takeBackCertificate(c.req.valid('json').number, actorOf(c)), 200))
