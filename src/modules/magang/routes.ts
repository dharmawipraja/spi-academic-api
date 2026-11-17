import { createRoute, z } from '@hono/zod-openapi'
import { createRouter } from '../../lib/errors.ts'
import { StatusSince } from '../../lib/fields.ts'
import { authErrors, errors, json, security } from '../../lib/openapi.ts'
import { actorOf } from '../../lib/request.ts'
import { allow } from '../auth/middleware.ts'
import { BulkTarget } from '../students/bulk.ts'
import { MagangBulkResult, startMagang } from './service.ts'

// The bodies live here, not in service.ts: the students module imports the magang service, and BulkTarget (from
// students/bulk.ts) used at load time there would close an import cycle
export const MagangStartBody = z.object({
  target: BulkTarget,
  // Tempat OJT: one of the partners (mitra)
  ojtPartnerId: z.uuid(),
  // An active dosen
  supervisorId: z.uuid(),
  // Mulai magang, a WITA day; today when left out
  since: StatusSince.optional(),
}).openapi('MagangStartBody')

const common = { tags: ['magang'], security, middleware: allow('staf_akademik') }

const startRoute = createRoute({
  ...common,
  method: 'post',
  path: '/start',
  request: { body: { content: json(MagangStartBody), required: true } },
  responses: {
    200: { content: json(MagangBulkResult), description: 'Mahasiswa In house mulai magang dan menjadi Training sejak hari Mulai; yang lain dilewati dan disebut di skipped (BUKAN_IN_HOUSE)' },
    400: errors('Dosen pembimbing bukan dosen aktif (NOT_A_LECTURER)'),
    ...authErrors,
    404: errors('Mitra (tempat OJT) tidak ditemukan'),
    422: errors('Data tidak valid'),
  },
})

export const magangRoutes = createRouter()
  .openapi(startRoute, async (c) => {
    const { target, ...input } = c.req.valid('json')
    return c.json(await startMagang(target, input, actorOf(c)), 200)
  })
