// Lists a request can send are capped, so one request can't ask Postgres for more bound values than it takes (65,534:
// a 500 and a Sentry issue) or run a query over tens of thousands of made-up ids (security review 2026-12-17)
import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor, jurusanId } from './helpers.ts'

const app = createApp()

test('a student filter with more values than any screen offers is refused as invalid, not a server error', async () => {
  const staf = await cookieFor(app)
  const angkatan = Array.from({ length: 70_000 }, () => 26)
  const res = await call(app, 'POST', '/api/students/login-activation/preview', { cookie: staf, json: { target: { filter: { angkatan } } } })
  expect(res.status).toBe(422)
  // A long but real filter still works
  const ok = await call(app, 'POST', '/api/students/login-activation/preview', { cookie: staf, json: { target: { filter: { angkatan: Array.from({ length: 30 }, (_, i) => i + 1) } } } })
  expect(ok.status).toBe(200)
})

test('a kurikulum semester takes at most 200 mata kuliah, like the dosen and the before list', async () => {
  const staf = await cookieFor(app)
  const path = `/api/curriculum-packages/${await jurusanId('FBS')}/d1/1`
  const res = await call(app, 'PUT', path, { cookie: staf, json: { courseIds: Array.from({ length: 201 }, () => randomUUID()) } })
  expect(res.status).toBe(422)
})

test('the partner and dosen searches are capped like the other searches', async () => {
  const staf = await cookieFor(app)
  const long = 'a'.repeat(201)
  expect((await call(app, 'GET', `/api/partners?search=${long}`, { cookie: staf })).status).toBe(422)
  expect((await call(app, 'GET', `/api/partners/options?search=${long}`, { cookie: staf })).status).toBe(422)
  expect((await call(app, 'GET', `/api/lecturers?search=${long}`, { cookie: staf })).status).toBe(422)
})
