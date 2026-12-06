import { createRoute } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import { Settings, SettingsInput, getSettings, updateSettings } from './service.ts'

const common = { tags: ['settings'], security, middleware: allow('admin_sistem', 'staf_akademik') }

const getRoute = createRoute({
  ...common,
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

export const settingsRoutes = createRouter()
  .openapi(getRoute, async (c) => c.json(await getSettings(), 200))
  .openapi(putRoute, async (c) => c.json(await updateSettings(c.req.valid('json'), actorOf(c)), 200))
