import { readFileSync } from 'node:fs'
import { eq, sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { usualTermDates } from '../src/modules/terms/service.ts'
import { call, cookieFor, makeTerm, ownerDb } from './helpers.ts'

const app = createApp()
const body = (academicYear: number, kind: 'ganjil' | 'genap') => ({ academicYear, kind, ...usualTermDates(academicYear, kind) })

test('activating a term switches the active one in one step', async () => {
  const cookie = await cookieFor(app)
  const a = await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'ganjil') })).json()
  const b = await (await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'genap') })).json()
  expect(a.name).toBe('Ganjil 2026/2027')
  await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  await call(app, 'POST', `/api/terms/${a.id}/close`, { cookie })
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
  await call(app, 'POST', `/api/terms/${a.id}/close`, { cookie })
  const res = await Promise.all([b, c].map((t) => call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })))
  // The second one finds the first still running (TERM_NOT_CLOSED) or older (TERM_OLDER). Never a 500
  expect(res.map((r) => r.status).sort()).toEqual([200, 409])
  expect((await db.select().from(terms).where(eq(terms.isActive, true)))).toHaveLength(1)
})

test('a term needs its dates in order, and activating one closes every earlier term for good', async () => {
  const cookie = await cookieFor(app)
  const bad = await call(app, 'POST', '/api/terms', { cookie, json: { ...body(2026, 'ganjil'), endsOn: '2026-07-31' } })
  expect([bad.status, (await bad.json()).error.code]).toEqual([400, 'TERM_DATES'])
  expect((await call(app, 'POST', '/api/terms', { cookie, json: { academicYear: 2026, kind: 'ganjil' } })).status).toBe(422)
  const [a, b] = await Promise.all([body(2026, 'ganjil'), body(2026, 'genap')].map(async (json) => (await call(app, 'POST', '/api/terms', { cookie, json })).json()))
  expect(a).toMatchObject({ startsOn: '2026-08-01', endsOn: '2027-01-31', closed: false })
  await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  await call(app, 'POST', `/api/terms/${a.id}/close`, { cookie })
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

test('close marks the active term closed and keeps it active', async () => {
  const cookie = await cookieFor(app)
  const t = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const res = await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie })
  expect([res.status, await res.json()]).toMatchObject([200, { id: t.id, isActive: true, closed: true }])
  const [row] = await db.select().from(terms).where(eq(terms.id, t.id))
  expect([row.isActive, row.closedAt !== null]).toEqual([true, true])
  const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.closed'))
  expect(audit).toMatchObject({ entityId: t.id, before: { closedAt: null } })
  expect((audit.after as { closedAt: string }).closedAt).toBeTruthy()
  // Closing again changes nothing and writes no second audit row
  expect((await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie })).status).toBe(200)
  expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.closed'))).toHaveLength(1)
  expect((await call(app, 'POST', `/api/terms/${crypto.randomUUID()}/close`, { cookie })).status).toBe(404)
})

test('close refuses a term that is not active', async () => {
  const cookie = await cookieFor(app)
  const t = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
  const res = await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie })
  expect([res.status, (await res.json()).error.code]).toEqual([409, 'TERM_NOT_ACTIVE'])
})

test('activate refuses while the active term is open', async () => {
  const cookie = await cookieFor(app)
  await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const next = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const res = await call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie })
  const err = (await res.json()).error
  expect([res.status, err.code]).toEqual([409, 'TERM_NOT_CLOSED'])
  expect(err.message).toBe('Semester Ganjil 2026/2027 masih berjalan. Tutup semester itu dulu, lalu mulai semester baru.')
})

test('activate after close works and still closes a skipped earlier term', async () => {
  const cookie = await cookieFor(app)
  const skipped = await makeTerm({ academicYear: 2025, kind: 'genap' })
  const running = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const next = await makeTerm({ academicYear: 2026, kind: 'genap' })
  expect((await call(app, 'POST', `/api/terms/${running.id}/close`, { cookie })).status).toBe(200)
  expect((await call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie })).status).toBe(200)
  const rows = await db.select().from(terms)
  const by = (id: string) => rows.find((r) => r.id === id)!
  expect([by(skipped.id), by(running.id), by(next.id)].map((r) => [r.isActive, r.closedAt !== null])).toEqual([[false, true], [false, true], [true, false]])
})

// terms.started_at (nilai mata kuliah fix round 1): set by the first Mulai, kept by Nonaktifkan; the migration marks the terms
// that already ran
test('Mulai semester marks the term started once, and Nonaktifkan keeps it', async () => {
  const cookie = await cookieFor(app)
  const t = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const startedAt = async () => (await db.select({ at: terms.startedAt }).from(terms).where(eq(terms.id, t.id)))[0].at
  expect(await startedAt()).toBeNull()
  expect((await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })).status).toBe(200)
  const first = await startedAt()
  expect(first).not.toBeNull()
  expect((await call(app, 'POST', `/api/terms/${t.id}/deactivate`, { cookie })).status).toBe(200)
  expect(await startedAt()).toEqual(first)
  expect((await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })).status).toBe(200)
  expect(await startedAt()).toEqual(first)
})

test('the started_at migration marks active, closed and once-activated terms, from their first activation', async () => {
  const backfill = readFileSync('drizzle/0016_tiresome_freak.sql', 'utf8').split('--> statement-breakpoint').find((s) => s.includes('UPDATE "terms"'))!
  const active = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const closed = await makeTerm({ academicYear: 2026, kind: 'genap', closed: true })
  const switchedOff = await makeTerm({ academicYear: 2026, kind: 'ganjil' })
  const never = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const at = new Date('2026-08-01T00:00:00Z')
  await db.insert(auditLogs).values({ action: 'term.activated', entityType: 'term', entityId: switchedOff.id, createdAt: at })
  await ownerDb.execute(sql`update terms set started_at = null`)
  await ownerDb.execute(sql.raw(backfill))
  const rows = Object.fromEntries((await db.select({ id: terms.id, at: terms.startedAt }).from(terms)).map((r) => [r.id, r.at]))
  expect(rows[active.id]).not.toBeNull()
  expect(rows[closed.id]).not.toBeNull()
  expect(rows[switchedOff.id]).toEqual(at)
  expect(rows[never.id]).toBeNull()
})

// A started term never ranks after the active one (fix round 2): a switched-off Genap that ran may hold nilai, and an
// earlier Ganjil made active would treat it as a later term whose rows go
test('Mulai of an earlier semester is refused once a later one has started, even switched off', async () => {
  const cookie = await cookieFor(app)
  const a = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const b = await makeTerm({ academicYear: 2027, kind: 'genap' })
  expect((await call(app, 'POST', `/api/terms/${b.id}/activate`, { cookie })).status).toBe(200)
  expect((await call(app, 'POST', `/api/terms/${b.id}/deactivate`, { cookie })).status).toBe(200)
  // Mulai of B closed A already
  const closed = await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  expect([closed.status, (await closed.json()).error.code]).toEqual([409, 'TERM_CLOSED'])
  // A left open (as data from before could): B has started, so A is older all the same
  await ownerDb.execute(sql`update terms set closed_at = null where id = ${a.id}`)
  const res = await call(app, 'POST', `/api/terms/${a.id}/activate`, { cookie })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'TERM_OLDER', message: 'Semester Ganjil 2027/2028 lebih lama dari semester yang sudah berjalan, jadi tidak bisa dimulai.' }])
})
