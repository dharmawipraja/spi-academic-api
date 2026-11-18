import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor } from './helpers.ts'

const app = createApp()
const id = '00000000-0000-4000-8000-000000000000'
// Every wisuda route a staff page uses, and the laporan and Luluskan routes that make a student Lulus; the role check
// comes before any validation, so the bodies can be empty
const routes: [string, string, object?][] = [
  ['GET', '/api/graduation-rounds'],
  ['POST', '/api/graduation-rounds', {}],
  ['PATCH', `/api/graduation-rounds/${id}`, {}],
  ['DELETE', `/api/graduation-rounds/${id}`],
  ['GET', `/api/graduation-rounds/${id}/candidates`],
  ['GET', `/api/graduation-rounds/${id}/attendance`],
  ['POST', `/api/graduation-rounds/${id}/close`, {}],
  ['POST', `/api/graduation-rounds/${id}/attendance-fix`, {}],
  ['GET', `/api/graduation-rounds/${id}/export`],
  ['GET', '/api/graduation-candidates/waiting'],
  ['GET', '/api/graduation-candidates/waiting/export'],
  ['GET', '/api/graduation-candidates/batal'],
  ['POST', '/api/graduation-candidates/actions', {}],
  ['POST', '/api/graduation-candidates/undo', {}],
  ['GET', `/api/magang/laporan/preview?studentProfileId=${id}`],
  ['POST', '/api/magang/laporan', {}],
  ['POST', '/api/magang/luluskan', {}],
  ['POST', '/api/magang/laporan/undo', {}],
  ['POST', '/api/magang/lulus/undo', {}],
]

test.each(['admin_sistem', 'pimpinan', 'mahasiswa', 'dosen'] as const)('%s is refused on every wisuda staff route', async (role) => {
  const cookie = await cookieFor(app, role)
  for (const [method, path, json] of routes) {
    expect([method, path, (await call(app, method, path, { cookie, json })).status]).toEqual([method, path, 403])
  }
})

test('without a login, wisuda routes and the student view answer 401', async () => {
  for (const [method, path, json] of [...routes, ['GET', '/api/me/graduation'] as [string, string]]) {
    expect([method, path, (await call(app, method, path, { json })).status]).toEqual([method, path, 401])
  }
})
