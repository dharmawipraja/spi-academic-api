import { z } from '@hono/zod-openapi'
import { ErrorSchema } from './errors.ts'

export const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })
export const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } })
export const security = [{ cookieAuth: [] }]
export const authErrors = { 401: errors('Belum masuk'), 403: errors('Tidak memiliki akses') }
export const IdParam = z.object({ id: z.uuid() })

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const xlsxContent = { [XLSX_MIME]: { schema: { type: 'string' as const, format: 'binary' } } }
const binary = { schema: { type: 'string' as const, format: 'binary' } }
export const docxPdfContent = { 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': binary, 'application/pdf': binary }
