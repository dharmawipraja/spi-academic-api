// Calls one route a few times as Staf Akademik (or the given role's account from bench.ts), for profiling with the
// database's statement log or node --cpu-prof:  node test/perf/one.ts <path> [times] [method] [body.json]
import { readFileSync } from 'node:fs'
import postgres from 'postgres'
import { RUN, runOn } from './env.ts'

const [mode, path, timesArg, method, bodyFile] = process.argv.slice(2)
if (mode === 'run') {
  const { createApp } = await import('../../src/app.ts')
  const { db } = await import('../../src/db/client.ts')
  const app = createApp()
  const sql = postgres(process.env.DATABASE_OWNER_URL!, { onnotice: () => {} })
  const email = process.env.PERF_AS ?? 'perf-staf@perf.local'
  const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' }, body: JSON.stringify({ identifier: email, password: 'perf-password-1' }) })
  if (res.status !== 200) throw new Error(`login ${res.status}: run bench.ts on this clone first`)
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!
  for (let i = 0; i < Number(timesArg ?? 5); i++) {
    await sql`select ${'perf-mark ' + i}::text`
    const t = performance.now()
    const r = await app.request(path!, { method: method ?? 'GET', headers: { Cookie: cookie, Origin: 'http://localhost:5173', ...(bodyFile ? { 'Content-Type': 'application/json' } : {}) }, ...(bodyFile ? { body: readFileSync(bodyFile, 'utf8') } : {}) })
    const body = await r.arrayBuffer()
    console.log(`${r.status} ${body.byteLength}b ${(performance.now() - t).toFixed(1)} ms`)
    if (process.env.PERF_SAVE && i === 0) (await import('node:fs')).writeFileSync(process.env.PERF_SAVE, Buffer.from(body))
  }
  await sql.end()
  await db.$client.end()
} else {
  runOn(RUN, 'test/perf/one.ts', ['run', mode!, path ?? '5', timesArg ?? 'GET', method ?? ''].filter(Boolean), { ...(process.env.PERF_AS ? { PERF_AS: process.env.PERF_AS } : {}), ...(process.env.PERF_SAVE ? { PERF_SAVE: process.env.PERF_SAVE } : {}) })
}
