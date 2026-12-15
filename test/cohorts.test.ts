import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { eq } from 'drizzle-orm'
import { cohortMemberships } from '../src/modules/students/schema.ts'
import { call, cookieFor, jurusanId, makeCohort, makeStudent, readXlsx, sheetFile, upload } from './helpers.ts'
import { defined } from '../src/lib/test-support.ts'

const app = createApp()

test('a kelas code is shown as typed and is unique across every jurusan, program and year', async () => {
  const cookie = await cookieFor(app)
  const body = { jurusanId: await jurusanId('FBS'), level: 'd2', intakeYear: 2026, label: ' fbs-d2  26a ', currentSemester: 1 }
  const c = await (await call(app, 'POST', '/api/cohorts', { cookie, json: body })).json()
  expect(c).toMatchObject({ label: 'FBS-D2 26A', name: 'FBS-D2 26A' })
  const other = { ...body, jurusanId: await jurusanId('HK'), level: 'd1', intakeYear: 2025, label: 'FBS-D2 26A' }
  expect((await (await call(app, 'POST', '/api/cohorts', { cookie, json: other })).json()).error.code).toBe('COHORT_EXISTS')
})

test('a kelas code is 1 to 12 letters, numbers, spaces or hyphens, starting with a letter or number', async () => {
  const cookie = await cookieFor(app)
  const body = { jurusanId: await jurusanId('FBS'), intakeYear: 2026, currentSemester: 1 }
  for (const label of ['', '-A', 'A_B', 'A/B', 'ABCDEFGHIJKLM']) {
    expect((await call(app, 'POST', '/api/cohorts', { cookie, json: { ...body, label } })).status, label).toBe(422)
  }
  for (const label of ['A', 'HK-D1 26A-B1', '12']) {
    expect((await call(app, 'POST', '/api/cohorts', { cookie, json: { ...body, label } })).status, label).toBe(201)
  }
  await expect(db.insert(cohorts).values({ ...body, label: 'A  B' })).rejects.toThrow()
})

test('only staf_akademik can create a cohort', async () => {
  const cookie = await cookieFor(app, 'pimpinan')
  const json = { jurusanId: await jurusanId('FBS'), level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 }
  expect((await call(app, 'POST', '/api/cohorts', { cookie, json })).status).toBe(403)
})

// A kelas mixes programs, so its semester goes as far as the longest one (D3, 6)
test('the current semester must fit the longest program', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  expect((await (await call(app, 'POST', '/api/cohorts', { cookie, json: { jurusanId: fbs, intakeYear: 2026, label: 'A', currentSemester: 7 } })).json()).error.code).toBe('SEMESTER_OUT_OF_RANGE')
  const { id } = await makeCohort()
  expect((await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { currentSemester: 7 } })).status).toBe(400)
  expect((await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { currentSemester: 6 } })).status).toBe(200)
})

test('a jurusan that still has cohorts cannot be deleted', async () => {
  await makeCohort({ jurusan: 'HK' })
  const res = await call(app, 'DELETE', `/api/jurusan/${await jurusanId('HK')}`, { cookie: await cookieFor(app) })
  expect((await res.json()).error.code).toBe('JURUSAN_IN_USE')
})

test('the cohort import validates every row first', async () => {
  const cookie = await cookieFor(app)
  await makeCohort({ jurusan: 'HK', label: 'A', code: 'A' })
  const head = ['Jurusan', 'Program', 'Tahun masuk', 'Gelombang masuk', 'Kelas', 'Semester sekarang']
  const bad = await sheetFile([head, ['FBS', 'D2', 2026, '', 'B', 1], ['FBS', 'D2', 2026, '', 'b', 1], ['FBS', 'D2', 2026, '', 'A', 1], ['FBS', 'D2', 'dua ribu', '', 'C', 1], ['FBS', 'D1', 2026, '', 'C', 7]])
  expect((await (await upload(app, '/api/cohorts/import', { cookie, file: bad })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Kelas', message: 'Kelas B muncul lebih dari sekali' },
    { row: 4, column: 'Kelas', message: 'Kode kelas ini sudah dipakai kelas lain. Cari kodenya di halaman Kelas tanpa filter.' },
    { row: 5, column: 'Tahun masuk', message: 'Tahun tidak valid' },
    { row: 6, column: 'Semester sekarang', message: 'Semester melebihi jumlah semester program' },
  ])
  expect(await db.select().from(cohorts)).toHaveLength(1)
  expect(await (await upload(app, '/api/cohorts/import', { cookie, file: await sheetFile([head, ['FBS', 'D2', 2026, '', 'B', 1]]) })).json()).toEqual({ imported: 1 })
})

test('a kelas everyone has left can be deleted; one that still has a member cannot', async () => {
  const cookie = await cookieFor(app)
  const a = await makeCohort({ label: 'A' })
  const b = await makeCohort({ label: 'B' })
  const s = await makeStudent({ cohortId: a.id, nim: '26FBS2001' })
  const del = (id: string) => call(app, 'DELETE', `/api/cohorts/${id}`, { cookie })
  const held = await del(a.id)
  expect(held.status).toBe(409)
  expect((await call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie, json: { cohortId: b.id } })).status).toBe(200)
  // The ended membership no longer holds kelas A
  expect((await del(a.id)).status).toBe(204)
  expect((await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, s.profileId))).map((m) => m.cohortId)).toEqual([b.id])
  expect((await del(b.id)).status).toBe(409)
})

test('a dry run of the kelas import writes nothing', async () => {
  const cookie = await cookieFor(app)
  const file = () => sheetFile([['Jurusan', 'Program', 'Tahun masuk', 'Gelombang masuk', 'Kelas', 'Semester sekarang'], ['FBS', 'D2', 2026, '', 'A', 1]])
  expect(await (await upload(app, '/api/cohorts/import?dryRun=1', { cookie, file: await file() })).json()).toEqual({ imported: 1 })
  expect(await db.select().from(cohorts)).toEqual([])
  expect(await (await upload(app, '/api/cohorts/import', { cookie, file: await file() })).json()).toEqual({ imported: 1 })
  expect(await db.select().from(cohorts)).toHaveLength(1)
})

test('a year or page number out of range is a 422, not a database error', async () => {
  const cookie = await cookieFor(app)
  for (const q of ['intakeYear=99999999999', 'intakeYear=1999', 'page=100000000000000000000']) {
    expect((await call(app, 'GET', `/api/cohorts?${q}`, { cookie })).status).toBe(422)
  }
  expect((await call(app, 'GET', '/api/students?page=100000000000000000000', { cookie })).status).toBe(422)
  expect((await call(app, 'GET', '/api/cohorts?intakeYear=2026', { cookie })).status).toBe(200)
})

// Gelombang masuk (spec 2026-11-22-gelombang-masuk-design.md)
test('a Non-reguler kelas is named as typed and cannot reuse a Reguler kelas code', async () => {
  const cookie = await cookieFor(app)
  await makeCohort({ code: 'FBS 26A' })
  const json = { jurusanId: await jurusanId('FBS'), level: 'd2', intakeYear: 2026, label: 'FBS 26A', currentSemester: 1, intakeWave: 'non_reguler' }
  expect((await (await call(app, 'POST', '/api/cohorts', { cookie, json })).json()).error.code).toBe('COHORT_EXISTS')
  const res = await call(app, 'POST', '/api/cohorts', { cookie, json: { ...json, label: 'FBS 26NR-A' } })
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ name: 'FBS 26NR-A', intakeWave: 'non_reguler' })
})

test('the kelas import refuses a code used by another kelas in the file or in the system', async () => {
  const cookie = await cookieFor(app)
  await makeCohort({ jurusan: 'HK', code: 'X1' })
  const head = ['Jurusan', 'Program', 'Tahun masuk', 'Gelombang masuk', 'Kelas', 'Semester sekarang']
  // Rows 5 and 6 repeat a code whose first row is refused for something else: the repeat is still named
  const file = await sheetFile([head, ['FBS', 'D2', 2026, '', 'Y1', 1], ['FBS', 'D1', 2025, '', 'y1', 1], ['FBS', 'D2', 2026, '', 'X1', 1], ['ZZ', 'D2', 2026, '', 'Q1', 1], ['FBS', 'D2', 2026, '', 'Q1', 1]])
  expect((await (await upload(app, '/api/cohorts/import', { cookie, file })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Kelas', message: 'Kelas Y1 muncul lebih dari sekali' },
    { row: 4, column: 'Kelas', message: 'Kode kelas ini sudah dipakai kelas lain. Cari kodenya di halaman Kelas tanpa filter.' },
    { row: 5, column: 'Jurusan', message: 'Jurusan ZZ tidak ditemukan' },
    { row: 6, column: 'Kelas', message: 'Kelas Q1 muncul lebih dari sekali' },
  ])
})

test('a kelas can be renamed to a free code only', async () => {
  const cookie = await cookieFor(app)
  const { id } = await makeCohort({ code: 'OLD' })
  await makeCohort({ jurusan: 'HK', code: 'TAKEN' })
  expect((await (await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { label: 'taken' } })).json()).error.code).toBe('COHORT_EXISTS')
  expect(await (await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { label: 'fbs 26a' } })).json()).toMatchObject({ label: 'FBS 26A', name: 'FBS 26A' })
})

test('the gelombang of a kelas changes only while it has no students', async () => {
  const cookie = await cookieFor(app)
  const { id } = await makeCohort()
  const res = await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { intakeWave: 'non_reguler' } })
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ intakeWave: 'non_reguler' })
  const log = (await (await call(app, 'GET', `/api/audit-logs?action=cohort.updated&entityId=${id}`, { cookie: await cookieFor(app, 'admin_sistem') })).json()).items[0]
  expect(log).toMatchObject({ before: { intakeWave: 'reguler' }, after: { intakeWave: 'non_reguler' } })
  await makeStudent({ cohortId: id, nim: '26FBS2001' })
  expect((await (await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { intakeWave: 'reguler' } })).json()).error.code).toBe('COHORT_HAS_STUDENTS')
})

test('the kelas list filters by gelombang', async () => {
  const cookie = await cookieFor(app)
  await makeCohort({ label: 'A' })
  const nr = await makeCohort({ label: 'A', intakeWave: 'non_reguler' })
  expect((await (await call(app, 'GET', '/api/cohorts?intakeWave=non_reguler', { cookie })).json()).items.map((c: { id: string }) => c.id)).toEqual([nr.id])
})

test('the kelas import reads Gelombang masuk', async () => {
  const cookie = await cookieFor(app)
  const head = ['Jurusan', 'Program', 'Tahun masuk', 'Gelombang masuk', 'Kelas', 'Semester sekarang']
  const bad = await sheetFile([head, ['FBS', 'D2', 2026, 'Malam', 'A', 1]])
  expect((await (await upload(app, '/api/cohorts/import', { cookie, file: bad })).json()).error.details.errors[0]).toMatchObject({ row: 2, column: 'Gelombang masuk' })
  const ok = await sheetFile([head, ['FBS', 'D2', 2026, 'Non-reguler', 'NR-A', 1], ['FBS', 'D2', 2026, '', 'A', 1]])
  expect(await (await upload(app, '/api/cohorts/import', { cookie, file: ok })).json()).toEqual({ imported: 2 })
  expect((await db.select().from(cohorts)).map((c) => c.intakeWave).sort()).toEqual(['non_reguler', 'reguler'])
})

test('a kelas file without the Gelombang masuk column imports as Reguler', async () => {
  const cookie = await cookieFor(app)
  const file = await sheetFile([['Jurusan', 'Program', 'Tahun masuk', 'Kelas', 'Semester sekarang'], ['FBS', 'D2', 2026, 'A', 1]])
  expect(await (await upload(app, '/api/cohorts/import', { cookie, file })).json()).toEqual({ imported: 1 })
  expect(defined((await db.select().from(cohorts))[0]).intakeWave).toBe('reguler')
})

test('deleting an unknown kelas is a 404, and the kelas template has the import columns', async () => {
  const cookie = await cookieFor(app)
  expect((await call(app, 'DELETE', '/api/cohorts/00000000-0000-4000-8000-000000000000', { cookie })).status).toBe(404)
  const res = await call(app, 'GET', '/api/cohorts/import-template', { cookie })
  expect(res.status).toBe(200)
  expect((await readXlsx(res))[0]).toEqual(['Jurusan', 'Tahun masuk', 'Gelombang masuk', 'Kelas', 'Semester sekarang'])
})
