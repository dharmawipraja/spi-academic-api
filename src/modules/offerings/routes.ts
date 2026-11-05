import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import { ClassPlan, GenerateClassesResult, generateClasses, planClasses } from './service.ts'

const common = { tags: ['class-offerings'], security, middleware: allow('staf_akademik') }

const planRoute = createRoute({
  ...common,
  method: 'get',
  path: '/plan',
  request: { query: z.object({ termId: z.uuid() }) },
  responses: { 200: { content: json(ClassPlan), description: 'Rencana kelas kuliah per kelas' }, ...authErrors, 404: errors('Semester tidak ditemukan'), 422: errors('Data tidak valid') },
})

const generateRoute = createRoute({
  ...common,
  method: 'post',
  path: '/generate',
  request: {
    body: {
      content: json(z.object({
        termId: z.uuid(),
        cohorts: z.array(z.object({ cohortId: z.uuid(), semester: z.number().int().min(1) })).min(1)
          .refine((l) => new Set(l.map((c) => c.cohortId)).size === l.length, 'Kelas tidak boleh diulang'),
      })),
      required: true,
    },
  },
  responses: { 200: { content: json(GenerateClassesResult), description: 'Hasil pembuatan kelas kuliah' }, ...authErrors, 404: errors('Semester atau kelas tidak ditemukan'), 422: errors('Data tidak valid') },
})

export const offeringRoutes = createRouter()
  .openapi(planRoute, async (c) => c.json(await planClasses(c.req.valid('query').termId), 200))
  .openapi(generateRoute, async (c) => c.json(await generateClasses(c.req.valid('json'), actorOf(c)), 200))
