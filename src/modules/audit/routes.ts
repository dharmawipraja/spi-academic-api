import { createRoute, z } from '@hono/zod-openapi'
import { ErrorSchema, createRouter } from '../../lib/errors.ts'
import { security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { requireAuth, requireRole } from '../auth/middleware.ts'
import { AUDIT_SORTS, AuditLogEntry, listAuditLogs } from './service.ts'

const errors = (description: string) => ({ content: { 'application/json': { schema: ErrorSchema } }, description })

// A WITA calendar day; the round trip through UTC rejects 2026-02-30 and 2026-13-01.
// Years before 1900 are refused because year 0000 is valid JS but makes Postgres throw.
const Day = z
  .string()
  .regex(/^(19|20)\d{2}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d))

const listRoute = createRoute({
  tags: ['audit'],
  security,
  middleware: [...requireAuth, requireRole('admin_sistem')] as const,
  method: 'get',
  path: '/',
  request: {
    query: PaginationQuery.extend({
      action: z.string().max(100).optional(),
      actorId: z.uuid().optional(),
      entityType: z.string().max(100).optional(),
      entityId: z.string().max(200).optional(),
      from: Day.optional(),
      to: Day.optional(),
      ...sortQuery(AUDIT_SORTS),
    }),
  },
  responses: {
    200: { content: { 'application/json': { schema: pageSchema(AuditLogEntry).openapi('AuditLogPage') } }, description: 'Log audit, terbaru lebih dulu' },
    401: errors('Belum masuk'),
    403: errors('Tidak memiliki akses'),
    422: errors('Data tidak valid'),
  },
})

export const auditRoutes = createRouter().openapi(listRoute, async (c) => c.json(await listAuditLogs(c.req.valid('query')), 200))
