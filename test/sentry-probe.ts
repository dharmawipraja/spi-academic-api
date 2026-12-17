// Run by test/sentry-envelopes.test.ts in its own process, because Sentry.init patches modules for the whole process.
// Sentry runs with the API's own settings (sentryOptions) and a transport that keeps the envelopes instead of sending
// them; nothing leaves the machine. The server is real, so each request gets its own Sentry scope as in production.
// Writes one JSON file (argv[2]): the request ids the answers named, and every envelope. The NIM it looks up comes in
// as argv[3], so it isn't in this file's source, which Sentry quotes beside an error's stack.
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import * as Sentry from '@sentry/node'
import { sentryOptions } from '../src/instrument.ts'
import type { AppEnv } from '../src/types.ts'

const [out, nim] = process.argv.slice(2) as [string, string]
const envelopes: unknown[] = []
Sentry.init({
  ...sentryOptions('https://public@o0.ingest.sentry.io/0'),
  transport: () => ({ send: async (envelope) => (envelopes.push(envelope), {}), flush: async () => true }),
  // The probe is its own browser: without this, its two requests would share the trace it sends them
  tracePropagationTargets: [],
})

const { serve } = await import('@hono/node-server')
const { Hono } = await import('hono')
const { requestId } = await import('hono/request-id')
const { accessLog, logger, requestContext } = await import('../src/lib/logger.ts')
const { handleError } = await import('../src/lib/errors.ts')
const { createKasir } = await import('../src/lib/kasir.ts')
const { runJob } = await import('../src/lib/jobs.ts')
logger.level = 'info'

// A stand-in kasir that refuses, so the request logs an error line and Sentry gets an issue
const kasirServer = createServer((_req, res) => res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}'))
await new Promise<void>((r) => kasirServer.listen(0, '127.0.0.1', r))
const kasirPort = (kasirServer.address() as { port: number }).port

const app = new Hono<AppEnv>()
  .onError(handleError)
  .use(requestId({ headerName: '' }))
  .use(requestContext)
  .use(accessLog)
  .get('/api/lookup/:wait', async (c) => {
    await new Promise((r) => setTimeout(r, Number(c.req.param('wait'))))
    // A fresh client per request, so each one's refusal is its own first and becomes an issue
    const kasir = createKasir({ url: `http://127.0.0.1:${kasirPort}/api_akademik.php`, apiKey: 'k'.repeat(64) })
    await kasir.find(nim).catch(() => null)
    // A line of its own per request (Sentry drops an event the same as the one before), to see whose tags it gets
    logger.error({ step: 'probe', email: ['probe-person', 'spi.test'].join('@') }, `probe failure after ${c.req.param('wait')} ms`)
    return c.json({ ok: true })
  })
  // A fault the same each time, as when a user retries after a 500
  .get('/api/boom', () => {
    throw new Error('the same fault')
  })
const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' })
await new Promise((r) => server.once('listening', r))
const port = (server.address() as { port: number }).port

// Two at once, the slow one first
const answers = await Promise.all([40, 1].map((wait) => fetch(`http://127.0.0.1:${port}/api/lookup/${wait}?q=Budi`)))
// Then one as the browser sends it from a page load it didn't sample: the API traces it all the same
const unsampled = await fetch(`http://127.0.0.1:${port}/api/lookup/1`, { headers: { 'sentry-trace': `${'a'.repeat(32)}-${'b'.repeat(16)}-0` } })
const requestIds = [...answers, unsampled].map((a) => a.headers.get('x-request-id'))
const boomIds: (string | null)[] = []
for (let i = 0; i < 2; i++) boomIds.push((await fetch(`http://127.0.0.1:${port}/api/boom`)).headers.get('x-request-id'))
await runJob('probe-job', async () => {
  logger.info('inside the job')
})

await Sentry.flush(5000)
server.close()
kasirServer.close()
writeFileSync(out, JSON.stringify({ requestIds, boomIds, envelopes }))
process.exit(0)
