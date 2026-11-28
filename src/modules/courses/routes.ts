import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Name } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema, sortQuery } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { COURSE_COLUMNS, COURSE_SORTS, Course, Weights, createCourse, deleteCourse, importCourses, listCourses, updateCourse } from './service.ts'

const common = { tags: ['courses'], security }
const Code = z.string().trim().toUpperCase().min(1).max(20)
const Sks = z.number().int().min(1).max(20)

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: { query: PaginationQuery.extend({ search: z.string().trim().max(200).optional(), ...sortQuery(COURSE_SORTS) }) },
  responses: { 200: { content: json(pageSchema(Course).openapi('CoursePage')), description: 'Daftar mata kuliah' }, ...authErrors, 422: errors('Data tidak valid') },
})

const createCourseRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: { body: { content: json(z.object({ code: Code, name: Name, nameIndonesian: Name, sks: Sks, weights: Weights.optional() })), required: true } },
  responses: { 201: { content: json(Course), description: 'Mata kuliah dibuat' }, ...authErrors, 409: errors('Kode mata kuliah sudah digunakan'), 422: errors('Data tidak valid') },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: { params: IdParam, body: { content: json(z.object({ code: Code.optional(), name: Name.optional(), nameIndonesian: Name.optional(), sks: Sks.optional(), weights: Weights.optional() })), required: true } },
  responses: {
    200: { content: json(Course), description: 'Mata kuliah diperbarui' },
    ...authErrors,
    404: errors('Mata kuliah tidak ditemukan'),
    409: errors('Kode mata kuliah sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const deleteRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'delete',
  path: '/{id}',
  request: { params: IdParam },
  responses: {
    204: { description: 'Mata kuliah dihapus' },
    ...authErrors,
    404: errors('Mata kuliah tidak ditemukan'),
    409: errors('Mata kuliah masih dipakai di kurikulum atau di jadwal semester (COURSE_IN_USE)'),
    422: errors('Data tidak valid'),
  },
})

export const courseRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listCourses(c.req.valid('query')), 200))
  .openapi(createCourseRoute, async (c) => c.json(await createCourse(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateCourse(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .openapi(deleteRoute, async (c) => {
    await deleteCourse(c.req.valid('param').id, actorOf(c))
    return c.body(null, 204)
  })
  .route('/', importRoutes({
    tag: 'courses',
    middleware: allow('staf_akademik'),
    columns: COURSE_COLUMNS,
    templateFilename: 'template-mata-kuliah.xlsx',
    returns: 'summary',
    run: importCourses,
  }))
