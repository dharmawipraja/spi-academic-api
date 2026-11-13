import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { call, cookieFor } from './helpers.ts'

const app = createApp()

test('activating a term switches the active one in one step', async () => {
  const cookie = await cookieFor(app)
  const a = await (await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil' } })).json()
  const b = await (await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'genap' } })).json()
  expect(a.name).toBe('Ganjil 2026/2027')
  await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  await call(app, 'POST', `/api/terms/${b.id}/activate`, { cookie })
  const list = await (await call(app, 'GET', '/api/terms', { cookie })).json()
  expect(list.total).toBe(2)
  expect(list.items.map((t: { name: string; isActive: boolean }) => [t.name, t.isActive])).toEqual([['Genap 2026/2027', true], ['Ganjil 2026/2027', false]])
})

test('the database refuses a second active term', async () => {
  await db.insert(terms).values({ academicYear: 2026, kind: 'ganjil', isActive: true })
  await expect(db.insert(terms).values({ academicYear: 2027, kind: 'ganjil', isActive: true })).rejects.toMatchObject({ cause: { code: '23505' } })
})

test('a term is unique per year and kind, and the active one cannot be deleted', async () => {
  const cookie = await cookieFor(app)
  const t = await (await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil' } })).json()
  expect((await (await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil' } })).json()).error.code).toBe('TERM_EXISTS')
  await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })
  expect((await (await call(app, 'DELETE', `/api/terms/${t.id}`, { cookie })).json()).error.code).toBe('TERM_ACTIVE')
})

test('the active term can be switched off, leaving none active, and then deleted', async () => {
  const cookie = await cookieFor(app)
  const t = await (await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil' } })).json()
  await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })
  const res = await call(app, 'POST', `/api/terms/${t.id}/deactivate`, { cookie })
  expect(res.status).toBe(200)
  expect((await res.json()).isActive).toBe(false)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(0)
  const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.deactivated'))
  expect(audit.entityId).toBe(t.id)
  expect((await call(app, 'DELETE', `/api/terms/${t.id}`, { cookie })).status).toBe(204)
  expect((await call(app, 'POST', `/api/terms/${t.id}/deactivate`, { cookie })).status).toBe(404)
})

test('two simultaneous activations leave exactly one active term and no 500', async () => {
  const cookie = await cookieFor(app)
  const [a, b, c] = await Promise.all([2026, 2027, 2028].map(async (academicYear) => (await call(app, 'POST', '/api/terms', { cookie, json: { academicYear, kind: 'ganjil' } })).json()))
  await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  const res = await Promise.all([b, c].map((t) => call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })))
  expect(res.map((r) => r.status)).toEqual([200, 200])
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(1)
})

test('only Staf Akademik manages terms', async () => {
  const cookie = await cookieFor(app, 'pimpinan')
  const [t] = await db.insert(terms).values({ academicYear: 2026, kind: 'ganjil' }).returning()
  expect((await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2027, kind: 'ganjil' } })).status).toBe(403)
  expect((await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })).status).toBe(403)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(0)
  await db.update(terms).set({ isActive: true }).where(eq(terms.id, t.id))
  expect((await call(app, 'POST', `/api/terms/${t.id}/deactivate`, { cookie })).status).toBe(403)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(1)
})
