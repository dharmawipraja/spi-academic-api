import { expect, test } from 'vitest'
import { inArray } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { call, cookieFor, createUser, loginAs, makeDosen, makeStudent } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

test('the Pegawai and Wisuda downloads are audited too', async () => {
  const admin = await createUser({ roles: ['admin_sistem'] })
  await makeDosen()
  const round = await makeRound()
  const s = await makeStudent({ nim: '24FBS1001', jurusan: 'FBS', level: 'd1' })
  await makeCandidate({ profileId: s.profileId, roundId: round.id })
  expect((await call(app, 'GET', '/api/employees/export?role=dosen', { cookie: await loginAs(app, admin) })).status).toBe(200)
  expect((await call(app, 'GET', `/api/graduation-rounds/${round.id}/export?word=belum_bayar`, { cookie: await cookieFor(app) })).status).toBe(200)
  const logs = await db.select().from(auditLogs).where(inArray(auditLogs.action, ['employee.exported', 'graduation.exported'])).orderBy(auditLogs.id)
  expect(logs.map((l) => [l.action, l.entityType, l.entityId, l.after])).toEqual([
    ['employee.exported', 'employee', null, { count: 1, filter: { role: ['dosen'] } }],
    ['graduation.exported', 'graduation_round', round.id, { count: 1, filter: { word: 'belum_bayar' } }],
  ])
  expect(defined(logs[0]).actorId).toBe(admin.id)
})
