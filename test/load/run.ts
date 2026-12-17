// One load run, start to finish, on this machine only:
//   node test/load/run.ts <label> <scenario> [KEY=VALUE ...]
// 1. academic_perf, fresh from academic_perf_base (test/perf/seed.ts), with the load test's accounts (prepare.ts)
// 2. the API as the Dockerfile starts it (instrument.ts preloaded), with production's settings: NODE_ENV=production,
//    info logs to stdout and daily files, Secure cookies, and a PROXY_SECRET only this run's k6 knows, as Caddy would
//    send. Every outside service is left out (test/perf/env.ts). Plus the probe (probe.ts) and the sampler (sampler.ts).
// 3. k6 (pages.js) with the scenario and KEY=VALUE settings, against http://127.0.0.1:3100
// 4. analyze.py over everything, into .tmp/load/<label>/analysis.md and .json
// KEY=VALUE pairs go to k6 (STEPS, STEP_S, PAGE, EXPORT, MIX_RATE); API_X=v sets X=v on the API process instead, for
// trying a fix without changing src/. LOAD_REUSE=1 skips step 1 (the clone keeps the previous run's writes).
// PROFILE=vps runs the API from its production image (the Dockerfile) as a container capped at 1 CPU, and caps the
// dev Postgres container at 1 CPU for the run (put back after): the VPS's 2 vCPUs, shared by the two. With it, VIA=web
// also starts academic-web's production image (Caddy; docker build -t academic-web:load ../academic-web) on 127.0.0.1:8080
// in front of the API, as Coolify runs it, and k6 goes through it: the page's own files, then /api through Caddy.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { RUN, perfEnv, runOn } from '../perf/env.ts'

const [label, scenario, ...pairs] = process.argv.slice(2)
if (!label || !scenario) throw new Error('node test/load/run.ts <label> <scenario> [KEY=VALUE ...]')
const settings = Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]))
const k6Settings = Object.entries(settings).filter(([k]) => !k.startsWith('API_'))
const apiSettings = Object.fromEntries(Object.entries(settings).filter(([k]) => k.startsWith('API_')).map(([k, v]) => [k.slice(4), v]))

const PORT = 3100
const WEB = settings.VIA === 'web'
if (WEB && settings.PROFILE !== 'vps') throw new Error('VIA=web needs PROFILE=vps (Caddy reaches the API on the Docker network)')
const BASE_URL = WEB ? 'http://127.0.0.1:8080' : `http://127.0.0.1:${PORT}`
const APP_ORIGIN = 'http://localhost:5173'
const dir = `.tmp/load/${label}`
rmSync(dir, { recursive: true, force: true })
mkdirSync(`${dir}/logs`, { recursive: true })

if (!process.env.LOAD_REUSE) {
  runOn(RUN, 'test/perf/seed.ts', ['clone'])
  runOn(RUN, 'test/load/prepare.ts', [], { COOKIE_SECURE: 'true' })
}

const secret = randomBytes(32).toString('hex')
const apiEnv = perfEnv(RUN, {
  NODE_ENV: 'production',
  LOG_LEVEL: 'info',
  LOG_DIR: `${dir}/logs`,
  PORT: String(PORT),
  LISTEN_HOST: '127.0.0.1',
  COOKIE_SECURE: 'true',
  PROXY_SECRET: secret,
  // Production's API container never has the owner's URL
  DATABASE_OWNER_URL: '',
  APP_VERSION: 'load-test',
  PROBE_FILE: `${dir}/probe.jsonl`,
  ...apiSettings,
})
const apiLog = openSync(`${dir}/api.log`, 'a')
const VPS = settings.PROFILE === 'vps'
const PG_CONTAINER = 'academic-api-postgres-1'
const API_CONTAINER = 'academic-load-api'
const WEB_CONTAINER = 'academic-load-web'
const node = ['--import', './src/instrument.ts', '--import', './test/load/probe.ts', 'src/index.ts']
let pgCpusBefore: string | null = null
if (VPS) {
  const built = spawnSync('docker', ['build', '-q', '-t', 'academic-api:load', '.'], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (built.status !== 0) throw new Error('docker build failed')
  spawnSync('docker', ['rm', '-f', API_CONTAINER], { stdio: 'ignore' })
  pgCpusBefore = String(spawnSync('docker', ['inspect', '-f', '{{.HostConfig.NanoCpus}}', PG_CONTAINER]).stdout).trim()
  if (spawnSync('docker', ['update', '--cpus', '1', PG_CONTAINER], { stdio: 'ignore' }).status !== 0) throw new Error('docker update --cpus failed')
}
// In a container: the database by its compose name, files under /out (this run's folder), listening on every interface
// of the container, published on this machine's loopback only
const containerEnv = { ...apiEnv, DATABASE_URL: apiEnv.DATABASE_URL!.replace('@localhost:5432/', '@postgres:5432/'), LOG_DIR: '/out/logs', PROBE_FILE: '/out/probe.jsonl', UPLOAD_DIR: '/tmp/uploads', LISTEN_HOST: '0.0.0.0' }
const startedAt = Date.now()
const api = VPS
  ? spawn('docker', ['run', '--rm', '--name', API_CONTAINER, '--cpus', '1', '--network', 'academic-api_default', '-p', `127.0.0.1:${PORT}:${PORT}`,
      '-v', `${process.cwd()}/${dir}:/out`, '-v', `${process.cwd()}/test/load/probe.ts:/app/test/load/probe.ts:ro`,
      ...Object.entries(containerEnv).filter(([k]) => k !== 'PATH' && k !== 'HOME').flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      'academic-api:load', 'node', ...node], { stdio: ['ignore', apiLog, apiLog] })
  : spawn(process.execPath, node, { env: apiEnv, stdio: ['ignore', apiLog, apiLog] })
let apiExit: { code: number | null; signal: string | null; at: number } | null = null
// Read through a function: TypeScript can't see the exit handler set it
const exited = () => apiExit as { code: number | null; signal: string | null; at: number } | null
const apiDone = new Promise<void>((resolve) => api.on('exit', (code, signal) => { apiExit = { code, signal, at: Date.now() }; resolve() }))
let sampler: ReturnType<typeof spawn> | null = null

try {
  for (let i = 0; ; i++) {
    if (apiExit) throw new Error(`The API exited before it was ready: ${JSON.stringify(apiExit)}, see ${dir}/api.log`)
    const up = await fetch(`http://127.0.0.1:${PORT}/api/health`).then((r) => r.ok, () => false)
    if (up) break
    if (i > 60) throw new Error('The API did not answer /api/health within 30 s')
    await new Promise((r) => setTimeout(r, 500))
  }
  if (WEB) {
    spawnSync('docker', ['rm', '-f', WEB_CONTAINER], { stdio: 'ignore' })
    const web = spawnSync('docker', ['run', '-d', '--name', WEB_CONTAINER, '--network', 'academic-api_default', '-p', '127.0.0.1:8080:80',
      '-e', `API_UPSTREAM=${API_CONTAINER}:${PORT}`, '-e', `PROXY_SECRET=${secret}`, 'academic-web:load'], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (web.status !== 0) throw new Error('could not start the web container')
    for (let i = 0; !(await fetch(`${BASE_URL}/api/health`).then((r) => r.ok, () => false)); i++) {
      if (i > 40) throw new Error('Caddy did not pass /api/health through within 20 s')
      await new Promise((r) => setTimeout(r, 500))
    }
  }
  sampler = spawn(process.execPath, ['test/load/sampler.ts', dir], { env: { ...perfEnv(RUN), CONTAINERS: [PG_CONTAINER, ...(VPS ? [API_CONTAINER] : []), ...(WEB ? [WEB_CONTAINER] : [])].join(',') }, stdio: 'inherit' })

  const k6Log = openSync(`${dir}/k6.log`, 'a')
  const env = ['BASE_URL=' + BASE_URL, 'APP_ORIGIN=' + APP_ORIGIN, 'PROXY_SECRET=' + secret, 'SCENARIO=' + scenario, 'OUT_DIR=' + dir, ...k6Settings.map(([k, v]) => `${k}=${v}`)]
  writeFileSync(`${dir}/run.json`, JSON.stringify({ label, scenario, settings, startedAt, k6StartedAt: Date.now() }, null, 1))
  console.log(`${label}: k6 ${scenario} ${k6Settings.map(([k, v]) => `${k}=${v}`).join(' ')} (log: ${dir}/k6.log)`)
  const k6 = spawnSync('k6', ['run', '--no-color', '--out', `csv=${dir}/k6.csv`, ...env.flatMap((e) => ['-e', e]), 'test/load/pages.js'],
    { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', K6_NO_USAGE_REPORT: 'true' }, stdio: ['ignore', k6Log, k6Log] })
  console.log(`${label}: k6 exited ${k6.status}${k6.status === 99 ? ' (a threshold stopped it)' : ''}`)
} finally {
  const stopAt = Date.now()
  sampler?.kill('SIGTERM')
  if (!apiExit) api.kill('SIGTERM')
  await Promise.race([apiDone, new Promise((r) => setTimeout(r, 10_000))])
  if (!apiExit) api.kill('SIGKILL')
  if (WEB) spawnSync('docker', ['rm', '-f', WEB_CONTAINER], { stdio: 'ignore' })
  if (VPS) {
    spawnSync('docker', ['rm', '-f', API_CONTAINER], { stdio: 'ignore' })
    // docker update can't take a cap away (--cpus 0 means "not given"), so no cap before becomes every CPU Docker has, which
    // behaves the same; docker compose up -d --force-recreate postgres puts the container back exactly
    const cpus = Number(pgCpusBefore || 0) ? Number(pgCpusBefore) / 1e9 : Number(String(spawnSync('docker', ['info', '-f', '{{.NCPU}}']).stdout).trim())
    spawnSync('docker', ['update', '--cpus', String(cpus), PG_CONTAINER], { stdio: 'ignore' })
  }
  const run = JSON.parse(String(spawnSync('cat', [`${dir}/run.json`]).stdout) || '{}')
  writeFileSync(`${dir}/run.json`, JSON.stringify({ ...run, label, scenario, settings, startedAt, stopAt, apiExit, apiCrashed: exited() !== null && exited()!.at < stopAt }, null, 1))
}

const analysis = spawnSync('python3', ['test/load/analyze.py', dir], { stdio: 'inherit' })
process.exit(analysis.status ?? 1)
