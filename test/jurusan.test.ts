import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { call, cookieFor } from './helpers.ts'

const app = createApp()

test('the three jurusan are seeded and every staff role can read them', async () => {
  const res = await call(app, 'GET', '/api/jurusan', { cookie: await cookieFor(app, 'staf_keuangan') })
  expect((await res.json()).items.map((j: { code: string }) => j.code)).toEqual(['FBP', 'FBS', 'HKF'])
  expect((await call(app, 'GET', '/api/jurusan', { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'POST', '/api/jurusan', { cookie: await cookieFor(app, 'staf_keuangan'), json: { code: 'TBG', name: 'X' } })).status).toBe(403)
})

test('jurusan codes are stored uppercase, 2 to 5 letters, and unique', async () => {
  const cookie = await cookieFor(app)
  const res = await call(app, 'POST', '/api/jurusan', { cookie, json: { code: ' tbg ', name: 'Tata Boga' } })
  expect(res.status).toBe(201)
  expect((await res.json()).code).toBe('TBG')
  expect((await (await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'TBG', name: 'Lain' } })).json()).error.code).toBe('JURUSAN_CODE_TAKEN')
  expect((await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'T1', name: 'Lain' } })).status).toBe(422)
})

test('editing and deleting an unused jurusan is audited', async () => {
  const cookie = await cookieFor(app)
  const j = await (await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'TBG', name: 'Tata Boga' } })).json()
  await call(app, 'PATCH', `/api/jurusan/${j.id}`, { cookie, json: { name: 'Tata Boga Baru' } })
  expect((await call(app, 'DELETE', `/api/jurusan/${j.id}`, { cookie })).status).toBe(204)
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.entityId, j.id)).orderBy(auditLogs.id)
  expect(rows.map((r) => r.action)).toEqual(['jurusan.created', 'jurusan.updated', 'jurusan.deleted'])
  expect(rows[1]).toMatchObject({ before: { name: 'Tata Boga' }, after: { name: 'Tata Boga Baru' } })
})
