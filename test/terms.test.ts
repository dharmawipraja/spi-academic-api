import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { usualTermDates } from '../src/modules/terms/service.ts'
import { call, cookieFor, makeTerm } from './helpers.ts'

const app = createApp()
const body = (academicYear: number, kind: 'ganjil' | 'genap') => ({ academicYear, kind, ...usualTermDates(academicYear, kind) })

test('activating a term switches the active one in one step', async () => {
  const cookie = await cookieFor(app)
  const a = await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'ganjil') })).json()
  const b = await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'genap') })).json()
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
  const t = await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'ganjil') })).json()
  expect((await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'ganjil') })).json()).error.code).toBe('TERM_EXISTS')
  await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })
  expect((await (await call(app, 'DELETE', `/api/terms/${t.id}`, { cookie })).json()).error.code).toBe('TERM_ACTIVE')
})

test('the active term can be switched off, leaving none active, and then deleted', async () => {
  const cookie = await cookieFor(app)
  const t = await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'ganjil') })).json()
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
  const [a, b, c] = await Promise.all([2026, 2027, 2028].map(async (academicYear) => (await call(app, 'POST', '/api/terms', { cookie, json: body(academicYear, 'ganjil') })).json()))
  await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  const res = await Promise.all([b, c].map((t) => call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })))
  // Whichever came second: 2028 after 2027 is fine; 2027 after 2028 is going back in time (TERM_OLDER). Never a 500
  expect(res[1].status).toBe(200)
  expect([200, 409]).toContain(res[0].status)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).map((t) => t.id)).toEqual([c.id])
})

test('a term needs its dates in order, and activating one closes every earlier term for good', async () => {
  const cookie = await cookieFor(app)
  const bad = await call(app, 'POST', '/api/terms', { cookie, json: { ...body(2026, 'ganjil'), endsOn: '2026-07-31' } })
  expect([bad.status, (await bad.json()).error.code]).toEqual([400, 'TERM_DATES'])
  expect((await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil' } })).status).toBe(422)
  const [a, b] = await Promise.all([body(2026, 'ganjil'), body(2026, 'genap')].map(async (json) => (await call(app, 'POST', '/api/terms', { cookie, json })).json()))
  expect(a).toMatchObject({ startsOn: '2026-08-01', endsOn: '2027-01-31', closed: false })
  await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  await call(app, 'POST', `/api/terms/${b.id}/activate`, { cookie })
  const list = (await (await call(app, 'GET', '/api/terms', { cookie })).json()).items
  expect(list.map((t: { name: string; isActive: boolean; closed: boolean }) => [t.name, t.isActive, t.closed])).toEqual([['Genap 2026/2027', true, false], ['Ganjil 2026/2027', false, true]])
  const again = await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  expect([again.status, (await again.json()).error.code]).toEqual([409, 'TERM_CLOSED'])
})

test('only Staf Akademik manages terms', async () => {
  const cookie = await cookieFor(app, 'pimpinan')
  const [t] = await db.insert(terms).values({ academicYear: 2026, kind: 'ganjil' }).returning()
  expect((await call(app, 'POST', '/api/terms', { cookie, json: body(2027, 'ganjil') })).status).toBe(403)
  expect((await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })).status).toBe(403)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(0)
  await db.update(terms).set({ isActive: true }).where(eq(terms.id, t.id))
  expect((await call(app, 'POST', `/api/terms/${t.id}/deactivate`, { cookie })).status).toBe(403)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(1)
})

test('Ubah tanggal changes an open term and audits it', async () => {
  const cookie = await cookieFor(app)
  const t = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const res = await call(app, 'PATCH', `/api/terms/${t.id}`, { cookie, json: { startsOn: '2027-02-03', endsOn: '2027-07-30' } })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: t.id, startsOn: '2027-02-03', endsOn: '2027-07-30' })
  const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.dates_changed'))
  expect(audits.length).toBe(1)
  expect(audits[0].entityId).toBe(t.id)
})

test('Ubah tanggal is refused on a closed term and for dates in the wrong order', async () => {
  const cookie = await cookieFor(app)
  const dates = { startsOn: '2027-02-03', endsOn: '2027-07-30' }
  const closed = await makeTerm({ closed: true })
  const res = await call(app, 'PATCH', `/api/terms/${closed.id}`, { cookie, json: dates })
  expect(res.status).toBe(409)
  expect((await res.json()).error.code).toBe('TERM_CLOSED')
  const open = await makeTerm({ academicYear: 2028 })
  const bad = await call(app, 'PATCH', `/api/terms/${open.id}`, { cookie, json: { startsOn: '2027-07-30', endsOn: '2027-02-03' } })
  expect(bad.status).toBe(400)
  expect((await bad.json()).error.code).toBe('TERM_DATES')
  expect((await call(app, 'PATCH', '/api/terms/00000000-0000-4000-8000-000000000000', { cookie, json: dates })).status).toBe(404)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.dates_changed'))).toHaveLength(0)
})

test('a semester lasts at most a year, so a mistyped year can\'t make thousands of meetings', async () => {
  const cookie = await cookieFor(app)
  const long = await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil', startsOn: '2026-08-01', endsOn: '2100-01-31' } })
  expect([long.status, (await long.json()).error]).toEqual([400, { code: 'TERM_DATES', message: 'Satu semester paling lama satu tahun. Periksa tahun tanggal selesai.' }])
  const open = await makeTerm({ academicYear: 2028 })
  const patch = await call(app, 'PATCH', `/api/terms/${open.id}`, { cookie, json: { startsOn: '2028-08-01', endsOn: '2029-08-03' } })
  expect((await patch.json()).error.code).toBe('TERM_DATES')
  expect((await call(app, 'PATCH', `/api/terms/${open.id}`, { cookie, json: { startsOn: '2028-08-01', endsOn: '2029-08-02' } })).status).toBe(200)
})
