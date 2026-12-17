import { afterEach, expect, test, vi } from 'vitest'
import { createApp } from '../src/app.ts'
import { watchPool } from '../src/lib/overload.ts'
import { FACET_CONNECTIONS, FACET_WAIT_MS, facetSlots } from '../src/modules/students/list.ts'
import { SHEET_WAIT_MS, sheetSlots } from '../src/lib/spreadsheet.ts'

// Load test 2026-12-17: past what the server can do, requests queued without end (2.4 GB, the health check past 5 s, work
// done for callers who had gone). While the database pool has had queries waiting for a connection without a break,
// a new request gets 503 SERVER_BUSY at once; the health check still answers.
let stop = () => {}
afterEach(() => {
  stop()
  vi.useRealTimers()
})

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('a standing queue in the pool turns new requests away with 503 and Retry-After, but not the health check', async () => {
  let waiting = 1
  stop = watchPool(() => waiting, { standingMs: 40, everyMs: 5 })
  const app = createApp()
  await pause(80)
  const res = await app.request('/api/auth/me')
  expect(res.status).toBe(503)
  expect(res.headers.get('Retry-After')).toBe('5')
  expect((await res.json()).error.code).toBe('SERVER_BUSY')
  expect((await app.request('/api/health')).status).toBe(200)
  // Once the queue empties, requests go through again
  waiting = 0
  await pause(20)
  expect((await app.request('/api/auth/me')).status).toBe(401)
})

test('a queue that empties within the window, like one page sending many requests at once, turns nobody away', async () => {
  let n = 0
  // Waiting on most samples, but empty every fourth one
  stop = watchPool(() => (n++ % 4 === 3 ? 0 : 3), { standingMs: 40, everyMs: 5 })
  const app = createApp()
  await pause(100)
  expect((await app.request('/api/auth/me')).status).toBe(401)
})

test('with no pool watcher running (as in the tests and the dev tools), nothing is turned away', async () => {
  expect((await createApp().request('/api/auth/me')).status).toBe(401)
})

test('a filter count that waits too long for its slot gives up with 503 SERVER_BUSY', async () => {
  vi.useFakeTimers()
  const releases: (() => void)[] = []
  const held = Array.from({ length: FACET_CONNECTIONS }, () => facetSlots(() => new Promise<void>((done) => releases.push(done))))
  const late = facetSlots(async () => 'counted')
  const settled = late.then(() => 'ran', (e: { status?: number; code?: string }) => `${e.status} ${e.code}`)
  await vi.advanceTimersByTimeAsync(FACET_WAIT_MS)
  expect(await settled).toBe('503 SERVER_BUSY')
  for (const r of releases) r()
  await Promise.all(held)
})

test('a download that waits too long for its turn gives up with 503 SERVER_BUSY', async () => {
  vi.useFakeTimers()
  let release = () => {}
  const held = sheetSlots(() => new Promise<void>((done) => (release = done)))
  const settled = sheetSlots(async () => 'built').then(() => 'ran', (e: { status?: number; code?: string }) => `${e.status} ${e.code}`)
  await vi.advanceTimersByTimeAsync(SHEET_WAIT_MS)
  expect(await settled).toBe('503 SERVER_BUSY')
  release()
  await held
})
