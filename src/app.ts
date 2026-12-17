import { requestId } from 'hono/request-id'
import { sql } from 'drizzle-orm'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { db } from './db/client.ts'
import { env } from './env.ts'
import { createRouter, handleError } from './lib/errors.ts'
import { accessLog, requestContext } from './lib/logger.ts'
import { originCheck } from './lib/origin.ts'
import { shedLoad } from './lib/overload.ts'
import { auditRoutes } from './modules/audit/routes.ts'
import { authRoutes } from './modules/auth/routes.ts'
import { fileRoutes } from './modules/files/routes.ts'
import { graduationCandidateRoutes, graduationMeRoutes, graduationRoundRoutes } from './modules/graduation/routes.ts'
import { cohortRoutes } from './modules/cohorts/routes.ts'
import { courseRoutes } from './modules/courses/routes.ts'
import { curriculumRoutes } from './modules/curriculum/routes.ts'
import { lecturerRoutes, meetingRoutes, meRoutes, offeringRoutes } from './modules/offerings/routes.ts'
import { kasirRoutes } from './modules/kasir/routes.ts'
import { magangMeRoutes, magangRoutes } from './modules/magang/routes.ts'
import { jurusanRoutes } from './modules/jurusan/routes.ts'
import { roomRoutes } from './modules/rooms/routes.ts'
import { settingsRoutes } from './modules/settings/routes.ts'
import { overviewRoutes } from './modules/overview/routes.ts'
import { partnerRoutes } from './modules/partners/routes.ts'
import { employeeRoutes } from './modules/employees/routes.ts'
import { studentMeRoutes, studentRoutes } from './modules/students/routes.ts'
import { termRoutes } from './modules/terms/routes.ts'
import { userRoutes } from './modules/users/routes.ts'
import type { AppEnv } from './types.ts'
import { bodyLimit } from 'hono/body-limit'
import { AppError } from './lib/errors.ts'

export function createApp(): OpenAPIHono<AppEnv> {
  const app = createRouter().basePath('/api')
  // Always our own id: one sent with the request (X-Request-Id) is ignored, so nobody can pass theirs off as another
  // request's in the logs. requestContext puts it on the answer.
  app.use(requestId({ headerName: '' }))
  app.use(requestContext)
  app.use(accessLog)
  // An overloaded API answers 503 at once instead of queueing without end (lib/overload.ts)
  app.use(shedLoad)
  // TRACE and the like are never used; 405 says so (404 would read as a missing page to a scanner)
  app.use(async (c, next) => {
    // A 405 must say what is allowed (RFC 9110); the methods the API uses anywhere is a fair answer for every path
    if (!USED_METHODS.has(c.req.method)) return c.json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Metode tidak didukung' } }, 405, { Allow: [...USED_METHODS].join(', ') })
    await next()
  })
  app.use(originCheck)
  // Every request body has a ceiling, read before the body is parsed: an upload's file goes up to 10 MB (with the form
  // around it), anything else is a JSON form that never needs more than 1 MB. Import routes keep their own 10 MB limit.
  const jsonLimit = bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Data yang dikirim terlalu besar') } })
  const formLimit = bodyLimit({ maxSize: 11 * 1024 * 1024, onError: () => { throw new AppError(413, 'FILE_TOO_LARGE', 'Ukuran file maksimal 10 MB') } })
  app.use((c, next) => (c.req.header('content-type')?.startsWith('multipart/form-data') ? formLimit(c, next) : jsonLimit(c, next)))
  // API responses carry personal data and temporary passwords; routes that need caching set their own header
  app.use(async (c, next) => {
    await next()
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store')
  })

  app.get('/health', async (c) => {
    await db.execute(sql`select 1`)
    return c.json({ status: 'ok', version: env.APP_VERSION })
  })

  app.route('/audit-logs', auditRoutes)
  app.route('/auth', authRoutes)
  app.route('/cohorts', cohortRoutes)
  app.route('/class-offerings', offeringRoutes)
  app.route('/courses', courseRoutes)
  app.route('/curriculum-packages', curriculumRoutes)
  app.route('/employees', employeeRoutes)
  app.route('/files', fileRoutes)
  app.route('/graduation-candidates', graduationCandidateRoutes)
  app.route('/graduation-rounds', graduationRoundRoutes)
  app.route('/jurusan', jurusanRoutes)
  app.route('/rooms', roomRoutes)
  app.route('/kasir-accounts', kasirRoutes)
  app.route('/lecturers', lecturerRoutes)
  app.route('/class-meetings', meetingRoutes)
  app.route('/magang', magangRoutes)
  app.route('/me', meRoutes)
  app.route('/me', graduationMeRoutes)
  app.route('/me', studentMeRoutes)
  app.route('/me', magangMeRoutes)
  app.route('/overview', overviewRoutes)
  app.route('/partners', partnerRoutes)
  app.route('/settings', settingsRoutes)
  app.route('/students', studentRoutes)
  app.route('/terms', termRoutes)
  app.route('/users', userRoutes)

  // A path the API serves, asked with a method it doesn't serve there, is a 405 that names the ones it does
  let known: { methods: string[]; pattern: RegExp }[] | undefined
  const routesByPath = () => {
    const byPath = new Map<string, Set<string>>()
    for (const r of app.routes) if (r.method !== 'ALL') byPath.set(r.path, (byPath.get(r.path) ?? new Set()).add(r.method))
    return [...byPath].map(([path, methods]) => ({ methods: [...methods], pattern: new RegExp(`^${path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/:[^/]+/g, '[^/]+')}$`) }))
  }
  app.notFound((c) => {
    known ??= routesByPath()
    const hits = known.filter((r) => r.pattern.test(c.req.path))
    // A static path (/students/import) wins over a parameter one (/students/:id), as in the router
    const exact = hits.filter((r) => !r.pattern.source.includes('[^/]+'))
    const allowed = [...new Set((exact.length ? exact : hits).flatMap((r) => r.methods))]
    if (allowed.length) return c.json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Metode tidak didukung' } }, 405, { Allow: allowed.join(', ') })
    return c.json({ error: { code: 'NOT_FOUND', message: 'Tidak ditemukan' } }, 404)
  })
  app.onError(handleError)
  return app
}

const USED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

type Operation = { parameters?: unknown[]; requestBody?: unknown; responses: Record<string, unknown> }
const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } })

export function buildOpenApiDocument(app: OpenAPIHono<AppEnv> = createApp()) {
  app.openAPIRegistry.registerComponent('securitySchemes', 'cookieAuth', { type: 'apiKey', in: 'cookie', name: 'sid' })
  const doc = app.getOpenAPI31Document({ openapi: '3.1.0', info: { title: 'SPI Academic API', version: '1.0.0' } })
  // Two answers every route can give, added here so no route has to remember them: a body that isn't readable JSON
  // (400, from the validator) and input that fails its schema (422, from handleError)
  for (const ops of Object.values(doc.paths ?? {})) {
    for (const op of Object.values(ops as unknown as Record<string, Operation>)) {
      if (op.requestBody) op.responses['400'] ??= errorResponse('Isi permintaan tidak bisa dibaca (BAD_REQUEST)')
      if (op.parameters?.length || op.requestBody) op.responses['422'] ??= errorResponse('Data tidak valid')
    }
  }
  return doc
}
