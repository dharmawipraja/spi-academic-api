import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor } from './helpers.ts'

const app = createApp()

test('a JSON body over 1 MB is refused before it is parsed; an ordinary one is not', async () => {
  const cookie = await cookieFor(app)
  const big = await call(app, 'POST', '/api/rooms', { cookie, json: { name: 'x'.repeat(1_100_000) } })
  expect([big.status, (await big.json()).error.code]).toEqual([413, 'PAYLOAD_TOO_LARGE'])
  expect((await call(app, 'POST', '/api/rooms', { cookie, json: { name: 'Ruang 101' } })).status).toBe(201)
})

test('a multipart body over 11 MB is refused as a file that is too large', async () => {
  const cookie = await cookieFor(app)
  const form = new FormData()
  form.append('file', new File([new Uint8Array(11 * 1024 * 1024 + 1)], 'besar.pdf', { type: 'application/pdf' }))
  const res = await app.request('/api/students/00000000-0000-4000-8000-000000000000/laporan', { method: 'POST', body: form, headers: { cookie, origin: 'http://localhost:5173' } })
  expect([res.status, (await res.json()).error.code]).toEqual([413, 'FILE_TOO_LARGE'])
})
