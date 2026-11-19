import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { buildOpenApiDocument, createApp } from '../src/app.ts'

test('openapi.json matches the routes', () => {
  const committed = JSON.parse(readFileSync('openapi.json', 'utf8'))
  expect(buildOpenApiDocument()).toEqual(committed)
})

test('every operation documents the 400 of an unreadable body and the 422 of invalid input', () => {
  const doc = buildOpenApiDocument() as unknown as { paths: Record<string, Record<string, { parameters?: unknown[]; requestBody?: unknown; responses: Record<string, unknown> }>> }
  const missing = Object.entries(doc.paths).flatMap(([path, ops]) => Object.entries(ops).flatMap(([method, op]) => [
    ...(op.requestBody && !op.responses['400'] ? [`${method} ${path} 400`] : []),
    ...((op.parameters?.length || op.requestBody) && !op.responses['422'] ? [`${method} ${path} 422`] : []),
  ]))
  expect(missing).toEqual([])
})

// The error descriptions name codes by hand (errors('… (CODE) …') in the routes), so a code renamed or dropped in a
// service would linger there; every one must still be a code the source writes as a string
test('every error code the API documents is one the source still uses', () => {
  const doc = buildOpenApiDocument() as unknown as { paths: Record<string, Record<string, { responses: Record<string, { description?: string }> }>> }
  const source = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join('src', f), 'utf8')).join('\n')
  const used = new Set(Array.from(source.matchAll(/'([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)'/g), (m) => m[1]))
  const stale = Object.entries(doc.paths).flatMap(([path, ops]) => Object.entries(ops).flatMap(([method, op]) => Object.entries(op.responses)
    .flatMap(([status, r]) => Array.from((r.description ?? '').matchAll(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g), (m) => m[0])
      .filter((code) => !status.startsWith('2') && !used.has(code)).map((code) => `${method} ${path} ${status}: ${code}`))))
  expect(stale).toEqual([])
})

test('methods the API never uses answer 405', async () => {
  const app = createApp()
  // TRACE itself can't be built with fetch's Request (a forbidden method), but the Node server passes it through the same way
  for (const method of ['PROPFIND', 'FOO']) {
    const res = await app.request('/api/students', { method })
    expect([res.status, res.headers.get('Allow')]).toEqual([405, 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS'])
  }
  expect((await app.request('/api/health')).status).toBe(200)
  // A path the API serves, with a method it doesn't serve there: 405 naming that path's own methods
  const put = await app.request('/api/students', { method: 'PUT' })
  expect([put.status, put.headers.get('Allow')]).toEqual([405, 'GET, POST'])
  const id = await app.request(`/api/terms/${crypto.randomUUID()}/activate`, { method: 'GET' })
  expect([id.status, id.headers.get('Allow')]).toEqual([405, 'POST'])
  // A static path wins over the /:id route that would also match it
  const imp = await app.request('/api/cohorts/import', { method: 'PUT' })
  expect([imp.status, imp.headers.get('Allow')]).toEqual([405, 'POST'])
  expect((await app.request('/api/tidak-ada')).status).toBe(404)
})
