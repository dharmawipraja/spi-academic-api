import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'

test('GET /api/health answers ok when the database responds', async () => {
  const res = await createApp().request('/api/health')
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ status: 'ok', version: 'dev' })
})

test('an unknown route returns the JSON error shape', async () => {
  const res = await createApp().request('/api/tidak-ada')
  expect(res.status).toBe(404)
  expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Tidak ditemukan' } })
})
