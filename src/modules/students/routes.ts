import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { Email, Name, Nim, Phone } from '../../lib/fields.ts'
import { importRoutes } from '../../lib/import-routes.ts'
import { IdParam, authErrors, errors, json, security } from '../../lib/openapi.ts'
import { PaginationQuery, pageSchema } from '../../lib/pagination.ts'
import { actorOf } from '../../lib/request.ts'
import { LEVELS, STAFF_ROLES } from '../../types.ts'
import { allow } from '../auth/middleware.ts'
import { termKindEnum } from '../terms/schema.ts'
import { genderEnum, studentStatusEnum } from './schema.ts'
import { STUDENT_COLUMNS, StudentSummary, createStudent, importStudents, listStudents, updateStudent } from './service.ts'

const common = { tags: ['students'], security }
const Status = z.enum(studentStatusEnum.enumValues)

const listRoute = createRoute({
  ...common,
  middleware: allow(...STAFF_ROLES),
  method: 'get',
  path: '/',
  request: {
    query: PaginationQuery.extend({
      search: z.string().max(200).optional(),
      jurusanId: z.uuid().optional(),
      level: z.enum(LEVELS).optional(),
      cohortId: z.uuid().optional(),
      status: Status.optional(),
    }),
  },
  responses: { 200: { content: json(pageSchema(StudentSummary).openapi('StudentPage')), description: 'Daftar mahasiswa' }, ...authErrors, 422: errors('Data tidak valid') },
})

const Fields = {
  nim: Nim,
  name: Name,
  gender: z.enum(genderEnum.enumValues),
  intakeYear: z.number().int().min(2000).max(2100),
  intakeTerm: z.enum(termKindEnum.enumValues),
  level: z.enum(LEVELS),
  jurusanId: z.uuid(),
  status: Status,
  outstandingBalance: z.number().int().min(0).max(1_000_000_000_000),
  email: Email.nullable(),
  phone: Phone.nullable(),
  cohortId: z.uuid().nullable(),
}

const createStudentRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'post',
  path: '/',
  request: {
    body: {
      content: json(z.object({
        ...Fields,
        status: Status.optional(),
        outstandingBalance: Fields.outstandingBalance.optional(),
        email: Fields.email.optional(),
        phone: Fields.phone.optional(),
        cohortId: Fields.cohortId.optional(),
      })),
      required: true,
    },
  },
  responses: {
    201: { content: json(StudentSummary), description: 'Mahasiswa dibuat' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa'),
    ...authErrors,
    404: errors('Jurusan atau kelas tidak ditemukan'),
    409: errors('NIM atau email sudah digunakan'),
    422: errors('Data tidak valid'),
  },
})

const updateRoute = createRoute({
  ...common,
  middleware: allow('staf_akademik'),
  method: 'patch',
  path: '/{id}',
  request: {
    params: IdParam,
    body: { content: json(z.object(Fields).partial()), required: true },
  },
  responses: {
    200: { content: json(StudentSummary), description: 'Mahasiswa diperbarui' },
    400: errors('Kelas harus sesuai jurusan, program dan tahun masuk mahasiswa'),
    ...authErrors,
    404: errors('Mahasiswa, jurusan atau kelas tidak ditemukan'),
    409: errors('NIM atau email sudah digunakan, atau mahasiswa ini sudah punya data lain yang berstatus In house, Training atau Cuti'),
    422: errors('Data tidak valid'),
  },
})

export const studentRoutes = createRouter()
  .openapi(listRoute, async (c) => c.json(await listStudents(c.req.valid('query')), 200))
  .openapi(createStudentRoute, async (c) => c.json(await createStudent(c.req.valid('json'), actorOf(c)), 201))
  .openapi(updateRoute, async (c) => c.json(await updateStudent(c.req.valid('param').id, c.req.valid('json'), actorOf(c)), 200))
  .route('/', importRoutes({
    tag: 'students',
    middleware: allow('staf_akademik'),
    columns: STUDENT_COLUMNS,
    templateFilename: 'template-mahasiswa.xlsx',
    returns: 'summary',
    run: importStudents,
  }))
