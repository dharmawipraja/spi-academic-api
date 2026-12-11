import { createRoute, z } from '@hono/zod-openapi'
import { ErrorSchema, createRouter } from '../../lib/errors.ts'
import { badOrigin, security } from '../../lib/openapi.ts'
import { requireAuth } from '../auth/middleware.ts'
import { openFile } from './service.ts'

const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })

const INLINE_TYPES = ['application/pdf', 'image/jpeg', 'image/png']
// encodeURIComponent leaves '()*' alone, which RFC 5987 does not allow in filename*
const encodeName = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)

const downloadRoute = createRoute({
  tags: ['files'],
  security,
  middleware: [...requireAuth] as const,
  method: 'get',
  path: '/{id}',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } }, description: 'Isi file' },
    401: errors('Belum masuk'),
    ...badOrigin,
    404: errors('File tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const fileRoutes = createRouter().openapi(downloadRoute, async (c) => {
  const { file, body } = await openFile(c.get('user'), c.req.valid('param').id)
  const disposition = INLINE_TYPES.includes(file.mimeType) ? 'inline' : 'attachment'
  return c.body(body, 200, {
    'Content-Type': file.mimeType,
    'Content-Length': String(file.sizeBytes),
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeName(file.originalName)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  })
})
