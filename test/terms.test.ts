import { readFileSync } from 'node:fs'
import { eq, sql } from 'drizzle-orm'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { terms } from '../src/modules/terms/schema.ts'
import { classMeetings, classOfferings, enrollments, meetingAttendance } from '../src/modules/offerings/schema.ts'
import { usualTermDates } from '../src/modules/terms/service.ts'
import { witaDate } from '../src/lib/time.ts'
import { call, cookieFor, makeCohort, makeCourse, makeStudent, makeTerm, ownerDb } from './helpers.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'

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

test('two first activations, with no term ever started, also leave one active term and no 500', async () => {
  const cookie = await cookieFor(app)
  const [a, b] = await Promise.all([body(2026, 'ganjil'), body(2026, 'genap')].map(async (json) => (await call(app, 'POST', '/api/terms', { cookie, json })).json()))
  const res = await Promise.all([a, b].map((t) => call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })))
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
  const t = firstRow(await db.insert(terms).values({ academicYear: 2026, kind: 'ganjil' }).returning())
  expect((await call(app, 'POST', '/api/terms', { cookie, json: body(2027, 'ganjil') })).status).toBe(403)
  expect((await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })).status).toBe(403)
  expect((await db.select().from(terms).where(eq(terms.isActive, true))).length).toBe(0)
  await db.update(terms).set({ isActive: true }).where(eq(terms.id, t.id))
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
  expect(defined(audits[0]).entityId).toBe(t.id)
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

test('a running semester\'s start can\'t move past today: its meetings so far would lose their students', async () => {
  // Mid-year, so dates either side of today stay in the term's start year (TERM_DATES) whenever this runs
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00+08:00') })
  onTestFinished(() => { vi.useRealTimers() })
  const cookie = await cookieFor(app)
  const today = witaDate(new Date())
  const t = await makeTerm({ academicYear: Number(today.slice(0, 4)) - 1, kind: 'genap', isActive: true })
  const parts = today.split('-').map(Number)
  const y = defined(parts[0], 'year')
  const m = defined(parts[1], 'month')
  const d = defined(parts[2], 'day')
  const day = (n: number) => new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
  await db.update(terms).set({ startsOn: day(-30), endsOn: day(150) }).where(eq(terms.id, t.id))
  const late = await call(app, 'PATCH', `/api/terms/${t.id}`, { cookie, json: { startsOn: day(1), endsOn: day(150) } })
  expect([late.status, (await late.json()).error?.code]).toEqual([400, 'TERM_STARTED'])
  expect((await call(app, 'PATCH', `/api/terms/${t.id}`, { cookie, json: { startsOn: day(0), endsOn: day(150) } })).status).toBe(200)
  // Not started yet, any start date goes
  const next = await makeTerm({ academicYear: Number(day(400).slice(0, 4)) })
  expect((await call(app, 'PATCH', `/api/terms/${next.id}`, { cookie, json: { startsOn: day(400), endsOn: day(500) } })).status).toBe(200)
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
  const row = firstRow(await db.select().from(terms).where(eq(terms.id, t.id)))
  expect([row.isActive, row.closedAt !== null]).toEqual([true, true])
  const audit = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.closed')))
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

// terms.started_at (nilai mata kuliah fix round 1): set by the first Mulai and kept by Tutup; the migration marks the terms
// that already ran
test('Mulai semester marks the term started once, and Tutup semester keeps it', async () => {
  const cookie = await cookieFor(app)
  const t = await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  const startedAt = async () => defined((await db.select({ at: terms.startedAt }).from(terms).where(eq(terms.id, t.id)))[0]).at
  expect(await startedAt()).toBeNull()
  expect((await call(app, 'POST', `/api/terms/${t.id}/activate`, { cookie })).status).toBe(200)
  const first = await startedAt()
  expect(first).not.toBeNull()
  expect((await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie })).status).toBe(200)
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


test('a semester starts in its own year and never shares a day with another; meeting head to tail is fine', async () => {
  const cookie = await cookieFor(app)
  const post = async (json: object) => { const r = await call(app, 'POST', '/api/terms', { cookie, json }); return [r.status, (await r.json()).error ?? 'ok'] }
  // "Genap 2026" typed as the even half of calendar 2026: Genap 2026/2027 starts in 2027
  expect(await post({ academicYear: 2026, kind: 'genap', startsOn: '2026-02-01', endsOn: '2026-07-31' }))
    .toEqual([400, { code: 'TERM_DATES', message: 'Semester Genap 2026/2027 mulai di tahun 2027. Periksa tahun tanggal mulai.' }])
  expect(await post({ academicYear: 2026, kind: 'ganjil', startsOn: '2027-08-01', endsOn: '2028-01-31' }))
    .toEqual([400, { code: 'TERM_DATES', message: 'Semester Ganjil 2026/2027 mulai di tahun 2026. Periksa tahun tanggal mulai.' }])
  expect(await post(body(2026, 'ganjil'))).toEqual([201, 'ok'])
  // Genap starting the day after Ganjil ends meets it head to tail
  expect(await post(body(2026, 'genap'))).toEqual([201, 'ok'])
  // Ganjil 2027 starting on the day Genap 2026/2027 ends shares that day
  expect(await post({ academicYear: 2027, kind: 'ganjil', startsOn: '2027-07-31', endsOn: '2028-01-31' }))
    .toEqual([400, { code: 'TERM_DATES', message: 'Tanggalnya bertumpuk dengan semester Genap 2026/2027 (1 Feb 2027 sampai 31 Jul 2027).' }])
  // Ubah tanggal checks the same against the other terms
  const ganjil = firstRow(await db.select().from(terms).where(eq(terms.kind, 'ganjil')))
  const patch = await call(app, 'PATCH', `/api/terms/${ganjil.id}`, { cookie, json: { startsOn: '2026-08-01', endsOn: '2027-02-15' } })
  expect([patch.status, (await patch.json()).error.code]).toEqual([400, 'TERM_DATES'])
  const year = await call(app, 'PATCH', `/api/terms/${ganjil.id}`, { cookie, json: { startsOn: '2025-08-01', endsOn: '2026-01-31' } })
  expect([year.status, (await year.json()).error.code]).toEqual([400, 'TERM_DATES'])
  expect((await call(app, 'PATCH', `/api/terms/${ganjil.id}`, { cookie, json: { startsOn: '2026-08-03', endsOn: '2027-01-30' } })).status).toBe(200)
})

test('Ubah tanggal on dates stored before the rule: the year is checked only when the start moves, and only an overlap the new dates add is refused', async () => {
  const cookie = await cookieFor(app)
  const patch = async (id: string, json: object) => { const r = await call(app, 'PATCH', `/api/terms/${id}`, { cookie, json }); return [r.status, (await r.json()).error ?? 'ok'] }
  await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  await makeTerm({ academicYear: 2027, kind: 'ganjil' })
  // Stored before the rule: it shares a week with the closed Ganjil 2026/2027
  const genap = firstRow(await db.insert(terms).values({ academicYear: 2026, kind: 'genap', startsOn: '2027-01-25', endsOn: '2027-07-31' }).returning())
  expect(await patch(genap.id, { startsOn: '2027-01-25', endsOn: '2027-07-20' })).toEqual([200, 'ok'])
  expect(await patch(genap.id, { startsOn: '2027-01-20', endsOn: '2027-07-20' })).toEqual([200, 'ok'])
  expect(await patch(genap.id, { startsOn: '2027-01-20', endsOn: '2027-08-05' }))
    .toEqual([400, { code: 'TERM_DATES', message: 'Tanggalnya bertumpuk dengan semester Ganjil 2027/2028 (1 Agu 2027 sampai 31 Jan 2028).' }])
  // Stored in the wrong year: its end can still change, its start only into the right year
  const late = firstRow(await db.insert(terms).values({ academicYear: 2028, kind: 'genap', startsOn: '2028-02-01', endsOn: '2028-07-31' }).returning())
  expect(await patch(late.id, { startsOn: '2028-02-01', endsOn: '2028-07-15' })).toEqual([200, 'ok'])
  expect((await patch(late.id, { startsOn: '2028-02-05', endsOn: '2028-07-15' }))[1]).toMatchObject({ code: 'TERM_DATES', message: 'Semester Genap 2028/2029 mulai di tahun 2029. Periksa tahun tanggal mulai.' })
})

test('a semester ranked before one already started can\'t be created', async () => {
  const cookie = await cookieFor(app)
  await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const res = await call(app, 'POST', '/api/terms', { cookie, json: body(2025, 'genap') })
  expect([res.status, (await res.json()).error]).toEqual([409, { code: 'TERM_OLDER', message: 'Semester Genap 2025/2026 lebih lama dari semester yang sudah berjalan, jadi tidak bisa dibuat.' }])
  // One ranked after it, not yet started, still goes
  expect((await call(app, 'POST', '/api/terms', { cookie, json: body(2026, 'genap') })).status).toBe(201)
})

test('a running semester\'s start can move earlier than today, to correct a start typed too late', async () => {
  // Mid-year, so dates either side of today stay in the term's start year (TERM_DATES) whenever this runs
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00+08:00') })
  onTestFinished(() => { vi.useRealTimers() })
  const cookie = await cookieFor(app)
  const today = witaDate(new Date())
  const parts = today.split('-').map(Number)
  const y = defined(parts[0], 'year')
  const m = defined(parts[1], 'month')
  const d = defined(parts[2], 'day')
  const day = (n: number) => new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
  // Typed a week late, Mulai pressed after the real start
  const t = await makeTerm({ academicYear: y - 1, kind: 'genap', isActive: true })
  await db.update(terms).set({ startsOn: day(-2), endsOn: day(150) }).where(eq(terms.id, t.id))
  expect((await call(app, 'PATCH', `/api/terms/${t.id}`, { cookie, json: { startsOn: day(-9), endsOn: day(150) } })).status).toBe(200)
})

test('Hapus semester takes a never-started semester whose classes were all cancelled, with them; any other with classes stays', async () => {
  const cookie = await cookieFor(app)
  const kelas = await makeCohort({ intakeYear: 2027, label: 'A' })
  const mk = await makeCourse('MK101', 3)
  const s = await makeStudent({ nim: '27FBS1001', jurusan: 'FBS', level: 'd2' })
  const classIn = async (termId: string, cancelled: boolean) => defined((await db.insert(classOfferings).values({ termId, cohortId: kelas.id, courseId: mk.id, semester: 1, cancelledAt: cancelled ? new Date() : null }).returning({ id: classOfferings.id }))[0]).id
  const del = async (id: string) => { const r = await call(app, 'DELETE', `/api/terms/${id}`, { cookie }); return [r.status, r.status === 204 ? null : (await r.json()).error.code] }
  const why = async (id: string) => (await (await call(app, 'DELETE', `/api/terms/${id}`, { cookie })).json()).error.message

  const typo = await makeTerm({ academicYear: 2030, kind: 'ganjil' })
  const o = await classIn(typo.id, true)
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o, termId: typo.id, courseId: mk.id, leftReason: 'cancelled', leftAt: new Date() })
  await db.insert(classMeetings).values({ offeringId: o, originalDate: '2030-08-05', originalStartsAt: '08:00', date: '2030-08-05', startsAt: '08:00', endsAt: '10:00' })
  expect(await del(typo.id)).toEqual([204, null])
  expect(await db.select().from(classOfferings).where(eq(classOfferings.id, o))).toHaveLength(0)
  const audit = firstRow(await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.deleted')))
  expect(audit.after).toEqual({ classesDeleted: 1 })

  // A live class keeps it
  const live = await makeTerm({ academicYear: 2031, kind: 'ganjil' })
  await classIn(live.id, false)
  expect(await del(live.id)).toEqual([409, 'TERM_IN_USE'])
  expect(await why(live.id)).toBe('Semester ini masih punya kelas kuliah yang belum dibatalkan. Batalkan semuanya dulu bila semester ini memang salah dibuat.')
  // So does absensi on a cancelled one
  const held = await makeTerm({ academicYear: 2032, kind: 'ganjil' })
  const h = await classIn(held.id, true)
  const m = firstRow(await db.insert(classMeetings).values({ offeringId: h, originalDate: '2032-08-02', originalStartsAt: '08:00', date: '2032-08-02', startsAt: '08:00', endsAt: '10:00' }).returning())
  await db.insert(meetingAttendance).values({ meetingId: m.id, studentProfileId: s.profileId, status: 'hadir' })
  expect(await del(held.id)).toEqual([409, 'TERM_IN_USE'])
  expect(await why(held.id)).toBe('Kelas kuliah semester ini sudah ada absensinya, jadi semester ini tidak bisa dihapus.')
  // Or nilai
  const scored = await makeTerm({ academicYear: 2034, kind: 'ganjil' })
  const sc = await classIn(scored.id, true)
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: sc, termId: scored.id, courseId: mk.id, leftReason: 'cancelled', leftAt: new Date(), scoreUjian: '70' })
  expect(await why(scored.id)).toBe('Kelas kuliah semester ini sudah ada nilainya, jadi semester ini tidak bisa dihapus.')
  // And a semester that was closed (skipped by a later Mulai), as it counts as started
  const skipped = await makeTerm({ academicYear: 2033, kind: 'ganjil', closed: true })
  await classIn(skipped.id, true)
  expect(await del(skipped.id)).toEqual([409, 'TERM_IN_USE'])
  expect(await why(skipped.id)).toBe('Semester Ganjil 2033/2034 sudah pernah dimulai, jadi tidak bisa dihapus.')
  // A semester that ran stays even with no classes: it is the history Luluskan reads (the first semester run here)
  const ran = await makeTerm({ academicYear: 2035, kind: 'ganjil', closed: true })
  expect(await del(ran.id)).toEqual([409, 'TERM_IN_USE'])
  expect(await why(ran.id)).toBe('Semester Ganjil 2035/2036 sudah pernah dimulai, jadi tidak bisa dihapus.')
})

test('Buka lagi (Admin Sistem) undoes an early Tutup and catches up what changed meanwhile (owner, 2026-12-09)', async () => {
  const staf = await cookieFor(app)
  const admin = await cookieFor(app, 'admin_sistem')
  const t = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const o = firstRow(await db.insert(classOfferings).values({ termId: t.id, cohortId: kelas.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  const s = await makeStudent({ nim: '26FBS4001', cohortId: kelas.id })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, source: 'kelas' })
  expect((await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie: staf })).status).toBe(200)
  // Cuti while it was closed: the frozen list keeps the row as it was
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'cuti', statusReason: 'Sakit' } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/terms/${t.id}/reopen`, { cookie: staf })).status).toBe(403)
  const res = await call(app, 'POST', `/api/terms/${t.id}/reopen`, { cookie: admin })
  expect([res.status, await res.json()]).toMatchObject([200, { id: t.id, isActive: true, closed: false }])
  // Caught up as Mulai would: the Cuti marks the row
  expect((await db.select({ leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId)))).toEqual([{ leftReason: 'status' }])
  const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'term.reopened'))
  expect(audit).toMatchObject({ entityId: t.id, after: { closedAt: null, classesLeft: 1 } })
  // Open again, it can be closed again
  expect((await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie: staf })).status).toBe(200)
})

test('Buka lagi dates a row marked for a status change while closed to the day the student left In house, not the reopen', async () => {
  const staf = await cookieFor(app)
  const admin = await cookieFor(app, 'admin_sistem')
  const t = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const kelas = await makeCohort({ intakeYear: 2026, label: 'A' })
  const o = firstRow(await db.insert(classOfferings).values({ termId: t.id, cohortId: kelas.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  const s = await makeStudent({ nim: '26FBS4003', cohortId: kelas.id })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, source: 'kelas', createdAt: new Date('2026-08-01T00:00:00Z') })
  await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie: staf })
  // Cuti, then Keluar, both while closed: absensi stops listing them from the Cuti's Sejak
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'cuti', statusReason: 'Sakit', statusSince: '2026-10-05' } })).status).toBe(200)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'keluar', statusReason: 'Pindah', statusSince: '2026-10-20' } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/terms/${t.id}/reopen`, { cookie: admin })).status).toBe(200)
  const [row] = await db.select({ leftAt: enrollments.leftAt, leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId))
  expect(row).toEqual({ leftAt: new Date('2026-10-04T16:00:00Z'), leftReason: 'status' })
})

test('Buka lagi refuses a semester a later Mulai ended, and one where a student moved kelas while it was closed', async () => {
  const staf = await cookieFor(app)
  const admin = await cookieFor(app, 'admin_sistem')
  const t = await makeTerm({ academicYear: 2026, kind: 'ganjil', isActive: true })
  const a = await makeCohort({ intakeYear: 2026, label: 'A' })
  const b = await makeCohort({ intakeYear: 2026, label: 'B' })
  const o = firstRow(await db.insert(classOfferings).values({ termId: t.id, cohortId: a.id, courseId: (await makeCourse('MK101')).id, semester: 1 }).returning())
  const s = await makeStudent({ nim: '26FBS4002', cohortId: a.id })
  await db.insert(enrollments).values({ studentProfileId: s.profileId, offeringId: o.id, source: 'kelas' })
  await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie: staf })
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { cohortId: b.id } })).status).toBe(200)
  const moved = await call(app, 'POST', `/api/terms/${t.id}/reopen`, { cookie: admin })
  expect([moved.status, (await moved.json()).error]).toMatchObject([409, { code: 'KELAS_BERUBAH', details: { nims: ['26FBS4002'] } }])
  // Moved back, it opens
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { cohortId: a.id } })).status).toBe(200)
  expect((await call(app, 'POST', `/api/terms/${t.id}/reopen`, { cookie: admin })).status).toBe(200)
  expect(await db.select({ offeringId: enrollments.offeringId, leftReason: enrollments.leftReason }).from(enrollments).where(eq(enrollments.studentProfileId, s.profileId))).toEqual([{ offeringId: o.id, leftReason: null }])
  // A semester a later Mulai ended stays closed
  const next = await makeTerm({ academicYear: 2026, kind: 'genap' })
  expect((await call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie: staf })).status).toBe(409)
  await call(app, 'POST', `/api/terms/${t.id}/close`, { cookie: staf })
  expect((await call(app, 'POST', `/api/terms/${next.id}/activate`, { cookie: staf })).status).toBe(200)
  const ended = await call(app, 'POST', `/api/terms/${t.id}/reopen`, { cookie: admin })
  expect([ended.status, (await ended.json()).error.code]).toEqual([409, 'TERM_NOT_ACTIVE'])
})
