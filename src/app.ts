import { requestId } from 'hono/request-id'
import { sql } from 'drizzle-orm'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { db } from './db/client.ts'
import { env } from './env.ts'
import { createRouter, handleError } from './lib/errors.ts'
import { accessLog } from './lib/logger.ts'
import { originCheck } from './lib/origin.ts'
import { auditRoutes } from './modules/audit/routes.ts'
import { authRoutes } from './modules/auth/routes.ts'
import { fileRoutes } from './modules/files/routes.ts'
import { graduationCandidateRoutes, graduationMeRoutes, graduationRoundRoutes } from './modules/graduation/routes.ts'
import { cohortRoutes } from './modules/cohorts/routes.ts'
import { courseRoutes } from './modules/courses/routes.ts'
import { curriculumRoutes } from './modules/curriculum/routes.ts'
import { lecturerRoutes, meRoutes, offeringRoutes } from './modules/offerings/routes.ts'
import { jurusanRoutes } from './modules/jurusan/routes.ts'
import { partnerRoutes } from './modules/partners/routes.ts'
import { employeeRoutes } from './modules/employees/routes.ts'
import { studentMeRoutes, studentRoutes } from './modules/students/routes.ts'
import { termRoutes } from './modules/terms/routes.ts'
import { userRoutes } from './modules/users/routes.ts'
import type { AppEnv } from './types.ts'

export function createApp(): OpenAPIHono<AppEnv> {
  const app = createRouter().basePath('/api')
  app.use(requestId())
  app.use(accessLog)
  app.use(originCheck)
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
  app.route('/lecturers', lecturerRoutes)
  app.route('/me', meRoutes)
  app.route('/me', graduationMeRoutes)
  app.route('/me', studentMeRoutes)
  app.route('/partners', partnerRoutes)
  app.route('/students', studentRoutes)
  app.route('/terms', termRoutes)
  app.route('/users', userRoutes)

  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Tidak ditemukan' } }, 404))
  app.onError(handleError)
  return app
}

export function buildOpenApiDocument(app: OpenAPIHono<AppEnv> = createApp()) {
  app.openAPIRegistry.registerComponent('securitySchemes', 'cookieAuth', { type: 'apiKey', in: 'cookie', name: 'sid' })
  return app.getOpenAPI31Document({ openapi: '3.1.0', info: { title: 'SPI Academic API', version: '1.0.0' } })
}
