import { z } from '@hono/zod-openapi'
import { ErrorSchema } from './errors.ts'

export const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })
export const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })
export const security = [{ cookieAuth: [] }]
// 403 is also BAD_ORIGIN: a write from another origin, or any request a browser marks cross-site (lib/origin.ts)
export const badOrigin = { 403: errors('Asal permintaan tidak diizinkan (BAD_ORIGIN)') }
export const authErrors = { 401: errors('Belum masuk'), 403: errors('Tidak memiliki akses (FORBIDDEN), harus ganti kata sandi dulu (PASSWORD_CHANGE_REQUIRED), atau asal permintaan tidak diizinkan (BAD_ORIGIN)') }
export const IdParam = z.object({ id: z.uuid() })
// Response dates, documented only (responses aren't validated): a WITA day, and an instant in ISO 8601 UTC
export const IsoDay = z.string().openapi({ format: 'date', example: '2026-08-01' })
export const IsoInstant = z.string().openapi({ format: 'date-time', example: '2026-08-01T01:30:00.000Z' })

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const xlsxContent = { [XLSX_MIME]: { schema: { type: 'string' as const, format: 'binary' } } }
const binary = { schema: { type: 'string' as const, format: 'binary' } }
export const docxPdfContent = { 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': binary, 'application/pdf': binary }
