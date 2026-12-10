import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { call, cookieFor } from './helpers.ts'

const app = createApp()

test('the three jurusan are seeded and every staff role can read them', async () => {
  const res = await call(app, 'GET', '/api/jurusan', { cookie: await cookieFor(app, 'pimpinan') })
  expect((await res.json()).items.map((j: { code: string }) => j.code)).toEqual(['FBP', 'FBS', 'HK'])
  expect((await call(app, 'GET', '/api/jurusan', { cookie: await cookieFor(app, 'dosen') })).status).toBe(403)
  expect((await call(app, 'POST', '/api/jurusan', { cookie: await cookieFor(app, 'pimpinan'), json: { code: 'TBG', name: 'X' } })).status).toBe(403)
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

test('the Indonesian name of a jurusan round-trips, trims, and null clears it', async () => {
  const cookie = await cookieFor(app)
  const j = await (await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'TBG', name: 'Tata Boga' } })).json()
  expect(j.nameIndonesian).toBeNull()
  const made = await (await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'TBH', name: 'Tata Boga Hidang', nameIndonesian: ' Tata Boga ' } })).json()
  expect(made.nameIndonesian).toBe('Tata Boga')
  expect((await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'TBI', name: 'X', nameIndonesian: '  ' } })).status).toBe(422)
  const set = await call(app, 'PATCH', `/api/jurusan/${j.id}`, { cookie, json: { nameIndonesian: '  Tata Hidangan (Pelayanan) ' } })
  expect((await set.json()).nameIndonesian).toBe('Tata Hidangan (Pelayanan)')
  expect((await (await call(app, 'GET', '/api/jurusan', { cookie })).json()).items.find((x: { id: string }) => x.id === j.id).nameIndonesian).toBe('Tata Hidangan (Pelayanan)')
  expect((await call(app, 'PATCH', `/api/jurusan/${j.id}`, { cookie, json: { nameIndonesian: '   ' } })).status).toBe(422)
  expect((await call(app, 'PATCH', `/api/jurusan/${j.id}`, { cookie, json: { nameIndonesian: 'x'.repeat(121) } })).status).toBe(422)
  const cleared = await call(app, 'PATCH', `/api/jurusan/${j.id}`, { cookie, json: { nameIndonesian: null } })
  expect((await cleared.json()).nameIndonesian).toBeNull()
})

test('a jurusan code edit is stored uppercase, may keep its own code, and refuses another jurusan\'s code; an unknown jurusan is a 404', async () => {
  const cookie = await cookieFor(app)
  const j = await (await call(app, 'POST', '/api/jurusan', { cookie, json: { code: 'TBG', name: 'Tata Boga' } })).json()
  const patch = (json: object, id = j.id) => call(app, 'PATCH', `/api/jurusan/${id}`, { cookie, json })
  expect((await (await patch({ code: 'tbx' })).json()).code).toBe('TBX')
  expect((await patch({ code: 'TBX', name: 'Tata Boga' })).status).toBe(200)
  expect((await (await patch({ code: 'fbs' })).json()).error.code).toBe('JURUSAN_CODE_TAKEN')
  const unknown = '00000000-0000-4000-8000-000000000000'
  expect((await patch({ name: 'X' }, unknown)).status).toBe(404)
  expect((await call(app, 'DELETE', `/api/jurusan/${unknown}`, { cookie })).status).toBe(404)
})
