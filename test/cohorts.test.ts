import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { cohorts } from '../src/modules/cohorts/schema.ts'
import { call, cookieFor, jurusanId, makeCohort, sheetFile, upload } from './helpers.ts'

const app = createApp()

test('a cohort is unique per jurusan, level, intake year and label', async () => {
  const cookie = await cookieFor(app)
  const body = { jurusanId: await jurusanId('FBS'), level: 'd2', intakeYear: 2026, label: ' a ', currentSemester: 1 }
  const c = await (await call(app, 'POST', '/api/cohorts', { cookie, json: body })).json()
  expect(c).toMatchObject({ label: 'A', name: 'FBS D2 2026 A' })
  expect((await (await call(app, 'POST', '/api/cohorts', { cookie, json: { ...body, label: 'A' } })).json()).error.code).toBe('COHORT_EXISTS')
})

test('only staf_akademik can create a cohort', async () => {
  const cookie = await cookieFor(app, 'staf_keuangan')
  const json = { jurusanId: await jurusanId('FBS'), level: 'd2', intakeYear: 2026, label: 'A', currentSemester: 1 }
  expect((await call(app, 'POST', '/api/cohorts', { cookie, json })).status).toBe(403)
})

test('the current semester must fit the level', async () => {
  const cookie = await cookieFor(app)
  const fbs = await jurusanId('FBS')
  expect((await (await call(app, 'POST', '/api/cohorts', { cookie, json: { jurusanId: fbs, level: 'd1', intakeYear: 2026, label: 'A', currentSemester: 3 } })).json()).error.code).toBe('SEMESTER_OUT_OF_RANGE')
  const { id } = await makeCohort({ level: 'd2' })
  expect((await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { currentSemester: 5 } })).status).toBe(400)
  expect((await call(app, 'PATCH', `/api/cohorts/${id}`, { cookie, json: { currentSemester: 4 } })).status).toBe(200)
})

test('a jurusan that still has cohorts cannot be deleted', async () => {
  await makeCohort({ jurusan: 'HKF' })
  const res = await call(app, 'DELETE', `/api/jurusan/${await jurusanId('HKF')}`, { cookie: await cookieFor(app) })
  expect((await res.json()).error.code).toBe('JURUSAN_IN_USE')
})

test('the cohort import validates every row first', async () => {
  const cookie = await cookieFor(app)
  await makeCohort({ label: 'A' })
  const head = ['Jurusan', 'Jenjang', 'Angkatan', 'Kelas', 'Semester Berjalan']
  const bad = await sheetFile([head, ['FBS', 'D2', 2026, 'B', 1], ['FBS', 'D2', 2026, 'b', 1], ['FBS', 'D2', 2026, 'A', 1], ['FBS', 'D2', 'dua ribu', 'C', 1], ['FBS', 'D1', 2026, 'C', 3]])
  expect((await (await upload(app, '/api/cohorts/import', { cookie, file: bad })).json()).error.details.errors).toEqual([
    { row: 3, column: 'Kelas', message: 'Kelas FBS D2 2026 B muncul lebih dari sekali' },
    { row: 4, column: 'Kelas', message: 'Kelas ini sudah ada' },
    { row: 5, column: 'Angkatan', message: 'Tahun tidak valid' },
    { row: 6, column: 'Semester Berjalan', message: 'Semester melebihi jumlah semester jenjang' },
  ])
  expect(await db.select().from(cohorts)).toHaveLength(1)
  expect(await (await upload(app, '/api/cohorts/import', { cookie, file: await sheetFile([head, ['FBS', 'D2', 2026, 'B', 1]]) })).json()).toEqual({ imported: 1 })
})
