// Run by run.ts next to the API: once a second, the API role's connections to academic_perf by state (how many of the
// pool's connections are busy, waiting on a lock, or idle in a transaction), and the CPU and memory of the containers in
// CONTAINERS (the Postgres one, and the API's in the vps profile) from docker stats. Appends JSON lines to
// <dir>/pg.jsonl and <dir>/docker.jsonl until it gets SIGTERM.
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import postgres from 'postgres'
import { RUN, assertPerfDatabase, ownerUrl } from '../perf/env.ts'

const dir = process.argv[2]
if (!dir) throw new Error('node test/load/sampler.ts <dir>')
assertPerfDatabase(RUN)
const CONTAINERS = (process.env.CONTAINERS ?? 'academic-api-postgres-1').split(',')
const sql = postgres(ownerUrl(RUN), { max: 1, onnotice: () => {} })

const timer = setInterval(async () => {
  try {
    const [row] = await sql`
      select count(*)::int as total,
        count(*) filter (where state = 'active')::int as active,
        count(*) filter (where state = 'idle')::int as idle,
        count(*) filter (where state like 'idle in transaction%')::int as "idleInTx",
        count(*) filter (where wait_event_type = 'Lock')::int as "lockWait",
        coalesce(max(extract(epoch from now() - query_start) * 1000) filter (where state = 'active'), 0)::int as "longestActiveMs"
      from pg_stat_activity where datname = ${RUN} and usename = 'academic_app'`
    appendFileSync(`${dir}/pg.jsonl`, JSON.stringify({ ts: Date.now(), ...row }) + '\n')
  } catch (err) {
    appendFileSync(`${dir}/pg.jsonl`, JSON.stringify({ ts: Date.now(), error: String(err) }) + '\n')
  }
}, 1000)

// docker stats repaints the screen each update; every update carries one name;CPU;memory line per container
const stats = spawn('docker', ['stats', '--format', '{{.Name}};{{.CPUPerc}};{{.MemUsage}}', ...CONTAINERS], { stdio: ['ignore', 'pipe', 'ignore'] })
stats.stdout.setEncoding('utf8')
stats.stdout.on('data', (raw: string) => {
  // Without the escape codes that clear the screen, which would otherwise stick to the first container's name
  const chunk = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '\n')
  for (const m of chunk.matchAll(/([\w.-]+);([\d.]+)%;([\d.]+)(MiB|GiB)/g)) {
    const memMb = Number(m[3]) * (m[4] === 'GiB' ? 1024 : 1)
    const who = m[1] === CONTAINERS[0] ? 'pg' : m[1]!.endsWith('-web') ? 'web' : 'api'
    appendFileSync(`${dir}/docker.jsonl`, JSON.stringify({ ts: Date.now(), [`${who}CpuPct`]: Number(m[2]), [`${who}MemMb`]: Math.round(memMb) }) + '\n')
  }
})

process.on('SIGTERM', async () => {
  clearInterval(timer)
  stats.kill()
  await sql.end({ timeout: 2 })
  process.exit(0)
})
