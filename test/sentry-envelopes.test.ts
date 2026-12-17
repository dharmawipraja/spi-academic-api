import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, expect, test } from 'vitest'

// What really leaves the API for Sentry, with its own settings: test/sentry-probe.ts runs Sentry in a process of its own
// with a transport that records the envelopes (nothing is sent), two requests at once and a background job.
type Item = [{ type: string }, Record<string, unknown>]
type Attr = { value: unknown }
type Log = { level: string; body: string; trace_id: string; attributes: Record<string, Attr> }
type Span = { name: string; trace_id: string; is_segment?: boolean; attributes: Record<string, Attr> }

const NIM = '26PROBE77'
let requestIds: string[] = []
let boomIds: string[] = []
let raw = ''
let items: Item[] = []

beforeAll(() => {
  const out = join(mkdtempSync(join(tmpdir(), 'sentry-probe-')), 'envelopes.json')
  // Never the real project, whatever the shell has set
  const env: Record<string, string | undefined> = { ...process.env, LOG_LEVEL: 'silent' }
  delete env['SENTRY_DSN']
  execFileSync(process.execPath, ['test/sentry-probe.ts', out, NIM], { env, stdio: ['ignore', 'ignore', 'inherit'], timeout: 60_000 })
  raw = readFileSync(out, 'utf8')
  if (process.env.ENVELOPES_OUT) writeFileSync(process.env.ENVELOPES_OUT, raw)
  const parsed = JSON.parse(raw) as { requestIds: string[]; boomIds: string[]; envelopes: [unknown, Item[]][] }
  requestIds = parsed.requestIds
  boomIds = parsed.boomIds
  items = parsed.envelopes.flatMap(([, i]) => i)
}, 90_000)

const of = (type: string) => items.filter(([h]) => h.type === type).map(([, p]) => p)
const logs = () => of('log').flatMap((p) => p.items as Log[])
const spans = () => of('span').flatMap((p) => (p.items as Span[] | undefined) ?? [p as unknown as Span])
const attr = (x: { attributes: Record<string, Attr> }, key: string) => x.attributes[key]?.value

test('each request has its own id on its trace, its log lines and its error, even when two run at once', () => {
  expect(new Set(requestIds).size).toBe(3)
  // requestIds[0] waited 40 ms, requestIds[1] waited 1 ms, both at once
  for (const [i, wait] of [[0, 40], [1, 1]] as const) {
    const id = requestIds[i]
    const root = spans().find((s) => s.is_segment && attr(s, 'request_id') === id)
    expect(root?.name).toBe('GET /api/lookup/:wait')
    const event = of('event').find((e) => e.message === `probe failure after ${wait} ms` && (e.tags as Record<string, string>).requestId === id)
    expect(event?.tags).toMatchObject({ requestId: id, step: 'probe' })
    const lines = logs().filter((l) => attr(l, 'requestId') === id)
    expect(lines.map((l) => l.body)).toEqual(expect.arrayContaining(['external call', `probe failure after ${wait} ms`, 'request']))
    // Every line of the request is joined to its trace
    expect(new Set(lines.map((l) => l.trace_id))).toEqual(new Set([root?.trace_id]))
  }
})

test('the same error in two requests is two events, each with its own request: a retry gives a code that finds its issue', () => {
  // One after the other, the same stack and message: Sentry's Dedupe integration would drop the second
  const faults = of('event').filter((e) => (e.exception as { values: { value: string }[] } | undefined)?.values[0]?.value === 'the same fault')
  expect(faults.map((e) => (e.tags as Record<string, string>).requestId)).toEqual(boomIds)
  expect(new Set(boomIds).size).toBe(2)
})

test("a request from a page load the browser didn't sample is still traced by the API", () => {
  const root = spans().find((s) => s.is_segment && attr(s, 'request_id') === requestIds[2])
  expect(root?.trace_id).toBe('a'.repeat(32))
})

test('a job run is its own trace, and its lines carry the job and its run id', () => {
  const job = spans().find((s) => s.is_segment && s.name === 'probe-job')
  expect(job).toBeDefined()
  const lines = logs().filter((l) => attr(l, 'job') === 'probe-job')
  expect(lines.map((l) => l.body)).toEqual(['inside the job', 'job done'])
  expect(lines.every((l) => l.trace_id === job?.trace_id && attr(l, 'runId') === attr(job!, 'run_id'))).toBe(true)
})

test('nothing sent names the NIM looked up, the kasir key, the query string or an email on a log line', () => {
  // The probe's error line carries an email: the line stays in the server's log, and Sentry gets it without the email
  expect(logs().some((l) => l.body.startsWith('probe failure'))).toBe(true)
  expect(raw).not.toContain('probe-person@spi.test')
  expect(raw).not.toContain(NIM)
  expect(raw).not.toContain('k'.repeat(64))
  expect(raw).not.toMatch(/Budi|[?&]q=|nim=/)
})
