// k6 load test: replays what the browser sends when a user opens a page of academic-web, against a local API started
// by run.ts on the academic_perf clone. Never production: the target must be this machine (see TARGET below).
//
// A page is the web's own requests for it on first load, in the same order: each step's requests go out at once
// (http.batch), as react-query fires them, and a step that needs an earlier answer (the active term, a total to page
// through) waits for it. The request map is academic-web's (src/features/*), read 2026-12-17.
//
// SCENARIO (env) picks the shape; run.ts passes the rest:
//   smoke     every page once per role, to check statuses and payloads
//   mix       the role-weighted page mix, arrivals stepped up through STEPS (pages/s), STEP_S seconds each
//   page      one PAGE alone, stepped the same way
//   exports   a steady MIX_RATE of the mix while 0, 1, 2 then 4 staff run EXPORT back to back
//   login     logins (and the Beranda after) stepped through STEPS, plus a steady MIX_RATE of the mix
// Every scenario also asks GET /api/health twice a second: the healthcheck Docker and UptimeRobot use.
import http from 'k6/http'
import { check } from 'k6'
import exec from 'k6/execution'
import { Counter, Trend } from 'k6/metrics'

// ---- Target: this machine only. There is no staging (ARCHITECTURE §8.1) and production is never a target. ----
const TARGET = __ENV.BASE_URL || 'http://127.0.0.1:3100'
const targetHost = (/^http:\/\/(\[[^\]]+\]|[^/:]+)(:\d+)?\/?$/.exec(TARGET) || [])[1]
if (!['127.0.0.1', 'localhost', '[::1]'].includes(targetHost)) throw new Error(`BASE_URL must be http on this machine (127.0.0.1, localhost or [::1]), not ${TARGET}`)
const BASE = TARGET.replace(/\/$/, '')

const A = JSON.parse(open('../../.tmp/load/accounts.json'))
const ORIGIN = __ENV.APP_ORIGIN
const SECRET = __ENV.PROXY_SECRET
const SCENARIO = __ENV.SCENARIO || 'smoke'
const STEPS = (__ENV.STEPS || '1,2,4').split(',').map(Number)
const STEP_S = Number(__ENV.STEP_S || 60)
const RAMP_S = 5
const MIX_RATE = Number(__ENV.MIX_RATE || 2)
const PAGE = __ENV.PAGE || 'mhs_beranda'
const EXPORT = __ENV.EXPORT || 'staf_excel'
const T = { timeout: '30s' }

const VIA_WEB = __ENV.VIA === 'web'
const FIRST_VISIT = Number(__ENV.FIRST_VISIT || 0.3)
const pageMs = new Trend('page_ms', true)
const pageFailed = new Counter('page_failed')

// ---- Accounts and the records each opens ----
const pick = (list) => list[Math.floor(Math.random() * list.length)]
const L = A.lookups
const staf = A.staff.filter((s) => s.role === 'staf_akademik')
const pimpinan = A.staff.filter((s) => s.role === 'pimpinan')
const teaching = A.dosen.filter((d) => d.offerings.length)

// What Caddy adds in front of the API: the visitor's address, and the secret that lets the API believe it. Each account
// gets its own address, as on a campus where people sign in from their phones.
const ipOf = (i) => `198.18.${(i >> 8) & 255}.${i & 255}`
function headers(acct, write) {
  const h = { 'X-Forwarded-For': ipOf(acct.ix || 0), 'Sec-Fetch-Site': 'same-origin' }
  if (SECRET) h['X-Proxy-Secret'] = SECRET
  if (acct.cookie) h.Cookie = acct.cookie
  if (write) {
    h.Origin = ORIGIN
    h['Content-Type'] = 'application/json'
  }
  return h
}
A.students.forEach((s, i) => (s.ix = i + 1))
A.dosen.forEach((d, i) => (d.ix = 2000 + i))
A.staff.forEach((s, i) => (s.ix = 4000 + i))

// The week the Kalender opens on: Monday to Sunday around today in WITA (UTC+8)
function witaWeek() {
  const now = new Date(Date.now() + 8 * 3600_000)
  const day = (now.getUTCDay() + 6) % 7
  const monday = new Date(now.getTime() - day * 86400_000)
  const iso = (d) => d.toISOString().slice(0, 10)
  return { from: iso(monday), to: iso(new Date(monday.getTime() + 6 * 86400_000)) }
}

// ---- Requests ----
// One step of a page: its requests at once. Each is checked for a 2xx answer and a body; returns the parsed answers.
function step(page, acct, reqs) {
  const batch = reqs.map((r) => ({
    method: r.method || 'GET',
    url: BASE + r.path,
    body: r.body === undefined ? null : JSON.stringify(r.body),
    params: { ...T, headers: headers(acct, r.method && r.method !== 'GET'), tags: { page, name: r.name || r.path.split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id') }, responseType: r.binary ? 'binary' : 'text' },
  }))
  const res = http.batch(batch)
  let ok = true
  const out = res.map((r, i) => {
    const want = reqs[i].status || 200
    const good = check(r, { [`${batch[i].params.tags.name} ${want}`]: (x) => x.status === want && (want !== 200 || (x.body && (x.body.length || x.body.byteLength) > 0)) }, { page })
    if (!good) ok = false
    if (!reqs[i].json || r.status !== 200) return null
    try { return r.json() } catch { return null }
  })
  return { ok, out }
}

// A list the web pages through until it has `total` rows, one request after another
function allPages(page, acct, path, name, size = 100) {
  let ok = true
  const sep = path.includes('?') ? '&' : '?'
  const first = step(page, acct, [{ path: `${path}${sep}page=1&pageSize=${size}`, name, json: true }])
  ok = first.ok
  const body = first.out[0]
  const items = body ? [...body.items] : []
  const total = body ? body.total : 0
  for (let p = 2; ok && items.length < total && p < 50; p++) {
    const next = step(page, acct, [{ path: `${path}${sep}page=${p}&pageSize=${size}`, name, json: true }])
    ok = next.ok
    if (next.out[0]) items.push(...next.out[0].items)
  }
  return { ok, items }
}

// Through Caddy (VIA=web): a page view starts with index.html (Cache-Control: no-cache, so it is asked for every time);
// on a first visit (FIRST_VISIT of them) also every hashed file it names, which the browser keeps a year after that
const ENC = { 'Accept-Encoding': 'zstd, gzip' }
function shell(page, assets) {
  const res = http.get(`${BASE}/`, { ...T, headers: ENC, tags: { page, name: '/ (index.html)' } })
  if (!check(res, { 'index.html 200': (r) => r.status === 200 && String(r.body).includes('<div id="root">') }, { page })) return false
  if (Math.random() >= FIRST_VISIT) return true
  const got = http.batch(assets.map((a) => ({ method: 'GET', url: BASE + a, params: { ...T, headers: ENC, responseType: 'none', tags: { page, name: '/assets/*' } } })))
  return got.every((r) => check(r, { 'asset 200': (x) => x.status === 200 }, { page }))
}

export function setup() {
  if (!VIA_WEB) return { assets: [] }
  const html = String(http.get(`${BASE}/`).body)
  const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]))]
  if (!assets.length) throw new Error('index.html names no /assets files')
  return { assets }
}

function timed(page, fn, data) {
  const start = Date.now()
  let ok = false
  try { ok = (!VIA_WEB || !data || shell(page, data.assets)) && fn() !== false } finally {
    pageMs.add(Date.now() - start, { page, ok: String(ok) })
    if (!ok) pageFailed.add(1, { page })
  }
}

// ---- Pages ----
const PAGES = {
  // Mahasiswa
  mhs_beranda: (a = pick(A.students)) => step('mhs_beranda', a, [{ path: '/api/auth/me' }]).ok && step('mhs_beranda', a, [
    { path: '/api/me/meetings-ahead' }, { path: '/api/me/nilai-saya' }, { path: '/api/me/absensi' },
    { path: '/api/me/data-diri' }, { path: '/api/me/magang' }, { path: '/api/me/graduation' },
  ]).ok,
  mhs_absensi: (a = pick(A.students)) => step('mhs_absensi', a, [{ path: '/api/me/absensi' }]).ok,
  mhs_nilai: (a = pick(A.students)) => step('mhs_nilai', a, [{ path: '/api/me/nilai-saya' }]).ok,
  // Dosen
  dosen_beranda: (a = pick(A.dosen)) => step('dosen_beranda', a, [{ path: '/api/auth/me' }]).ok && step('dosen_beranda', a, [
    { path: '/api/me/teaching-meetings' }, { path: '/api/me/teaching' }, { path: '/api/me/nilai-students?page=1&pageSize=1' },
  ]).ok,
  // Opening a held meeting's absensi; half the time Simpan with a few rows as they are (the page sends changed rows only)
  dosen_pertemuan: (a = pick(teaching)) => {
    const o = pick(a.offerings)
    const got = step('dosen_pertemuan', a, [{ path: `/api/class-meetings/${o.meeting.id}/attendance`, name: '/api/class-meetings/:id/attendance', json: true }])
    if (!got.ok) return false
    if (Math.random() < 0.5 && got.out[0] && got.out[0].editable) {
      return step('dosen_pertemuan', a, [{ method: 'PUT', path: `/api/class-meetings/${o.meeting.id}/attendance`, name: 'PUT /api/class-meetings/:id/attendance', body: { materi: 'Load', metode: 'Load', statuses: o.meeting.marks.slice(0, 3) } }]).ok
    }
    return true
  },
  dosen_nilai: (a = pick(A.dosen)) => step('dosen_nilai', a, [{ path: '/api/me/nilai-students?page=1&pageSize=50' }]).ok,
  // Staf Akademik
  staf_beranda: (a = pick(staf)) => {
    const p = 'staf_beranda'
    if (!step(p, a, [{ path: '/api/auth/me' }]).ok) return false
    const s = step(p, a, [
      { path: '/api/students/count', name: '/api/students/count' },
      { path: '/api/students/count?magang=menunggu_lunas&payment=lunas&nilai=lulus', name: '/api/students/count' },
      { path: '/api/students/count?magang=menunggu_lunas&nilai=lulus', name: '/api/students/count' },
      { path: '/api/students/count?magang=sedang&lama6=true', name: '/api/students/count' },
      { path: '/api/students/count?status=in_house&kelas=none', name: '/api/students/count' },
      { path: '/api/students/facets' }, { path: '/api/jurusan?pageSize=1' }, { path: '/api/curriculum-packages?pageSize=1' },
      { path: '/api/cohorts?pageSize=1' }, { path: '/api/lecturers?pageSize=1' }, { path: '/api/rooms?pageSize=1' },
      { path: '/api/graduation-rounds' }, { path: '/api/terms?pageSize=100' },
    ])
    if (!s.ok) return false
    if (!allPages(p, a, '/api/curriculum-packages', '/api/curriculum-packages').ok) return false
    if (!allPages(p, a, `/api/class-offerings?termId=${L.termId}`, '/api/class-offerings').ok) return false
    return step(p, a, [{ path: `/api/class-offerings/plan?termId=${L.termId}` }]).ok
  },
  staf_mahasiswa: (a = pick(staf)) => step('staf_mahasiswa', a, [
    { path: '/api/students?sort=nim&dir=asc&page=1&pageSize=50' }, { path: '/api/students/facets' },
  ]).ok,
  // Typing a name: the search goes out 300 ms after the last key, with the list and its counts
  staf_cari: (a = pick(staf)) => {
    const q = pick(['ni', 'pu', 'ka', 'ma', 'de', 'wa', 'ri', 'su', 'ay', 'gu'])
    return step('staf_cari', a, [
      { path: `/api/students?search=${q}&sort=nim&dir=asc&page=1&pageSize=50`, name: '/api/students?search' }, { path: `/api/students/facets?search=${q}`, name: '/api/students/facets?search' },
    ]).ok
  },
  staf_detail: (a = pick(staf)) => {
    const id = pick(L.studentIds)
    return step('staf_detail', a, [{ path: `/api/students/${id}` }, { path: `/api/students/${id}/history` }]).ok && step('staf_detail', a, [
      { path: `/api/students/${id}/prior-grades` }, { path: `/api/students/${id}/course-nilai` },
      { path: `/api/students/${id}/transkrip` }, { path: `/api/students/${id}/changes?page=1&pageSize=3` },
    ]).ok
  },
  staf_kalender: (a = pick(staf)) => {
    const p = 'staf_kalender'
    const w = witaWeek()
    if (!step(p, a, [{ path: '/api/terms?pageSize=100' }]).ok) return false
    if (!allPages(p, a, '/api/cohorts', '/api/cohorts').ok) return false
    const offerings = allPages(p, a, `/api/class-offerings?termId=${L.termId}`, '/api/class-offerings')
    if (!offerings.ok) return false
    if (!step(p, a, [{ path: `/api/class-meetings?termId=${L.termId}&from=${w.from}&to=${w.to}` }, { path: `/api/class-offerings/plan?termId=${L.termId}` }]).ok) return false
    return allPages(p, a, '/api/curriculum-packages', '/api/curriculum-packages').ok
  },
  staf_kelas_kuliah: (a = pick(staf)) => {
    const p = 'staf_kelas_kuliah'
    return step(p, a, [{ path: '/api/terms?pageSize=100' }]).ok && allPages(p, a, '/api/cohorts', '/api/cohorts').ok &&
      step(p, a, [{ path: `/api/class-offerings?termId=${L.termId}&page=1&pageSize=20` }]).ok
  },
  pimpinan_overview: (a = pick(pimpinan)) => step('pimpinan_overview', a, [{ path: '/api/auth/me' }]).ok && step('pimpinan_overview', a, [{ path: '/api/overview' }]).ok,
  // Downloads, for the exports scenario
  staf_excel: (a = pick(staf)) => step('staf_excel', a, [{ path: '/api/students/export', binary: true }]).ok,
  staf_transkrip_pdf: (a = pick(staf)) => step('staf_transkrip_pdf', a, [{ path: `/api/students/${pick(L.lulusIds)}/documents/transkrip?format=pdf`, name: '/api/students/:id/documents/transkrip', binary: true }]).ok,
  staf_kelas_excel: (a = pick(staf)) => step('staf_kelas_excel', a, [{ path: `/api/class-offerings/export?termId=${L.termId}`, binary: true }]).ok,
  // Login page: its sign-in check (401), the login, then the home page with the new session
  login: () => {
    const s = pick(A.students)
    if (!step('login', { ix: s.ix }, [{ path: '/api/auth/me', status: 401 }]).ok) return false
    const res = http.post(`${BASE}/api/auth/login`, JSON.stringify({ identifier: s.nim || s.email, password: A.password }), { ...T, headers: headers({ ix: s.ix }, true), tags: { page: 'login', name: 'POST /api/auth/login' } })
    if (!check(res, { 'POST /api/auth/login 200': (r) => r.status === 200 }, { page: 'login' })) return false
    const set = res.headers['Set-Cookie'] || ''
    const cookie = String(set).split(';')[0]
    return PAGES.mhs_beranda({ ix: s.ix, cookie })
  },
}

// The page mix at a busy hour: mostly students checking their day, absensi and nilai; dosen taking absensi; a few staff
const MIX = [
  ['mhs_beranda', 30], ['mhs_absensi', 18], ['mhs_nilai', 17],
  ['dosen_beranda', 5], ['dosen_pertemuan', 6], ['dosen_nilai', 2],
  ['staf_beranda', 2], ['staf_mahasiswa', 4], ['staf_cari', 3], ['staf_detail', 6],
  ['staf_kalender', 2], ['staf_kelas_kuliah', 2], ['pimpinan_overview', 3],
]
const MIX_TOTAL = MIX.reduce((s, [, w]) => s + w, 0)
function mixPage() {
  let r = Math.random() * MIX_TOTAL
  for (const [name, w] of MIX) if ((r -= w) < 0) return name
  return MIX[0][0]
}

// ---- Scenarios ----
const stepped = (steps) => {
  const stages = []
  for (const s of steps) stages.push({ target: s, duration: `${RAMP_S}s` }, { target: s, duration: `${STEP_S}s` })
  return stages
}
const steppedTotal = (steps) => steps.length * (RAMP_S + STEP_S)
const arrivals = (exec, steps, max) => ({ executor: 'ramping-arrival-rate', exec, startRate: 0, timeUnit: '1s', preAllocatedVUs: 50, maxVUs: max, stages: stepped(steps) })
const healthScenario = (seconds) => ({ executor: 'constant-arrival-rate', exec: 'health', rate: 2, timeUnit: '1s', duration: `${seconds}s`, preAllocatedVUs: 5, maxVUs: 200 })

const scenarios = {}
if (SCENARIO === 'smoke') {
  scenarios.smoke = { executor: 'per-vu-iterations', exec: 'smoke', vus: 1, iterations: 1 }
} else if (SCENARIO === 'mix' || SCENARIO === 'page') {
  scenarios.main = arrivals(SCENARIO === 'mix' ? 'mix' : 'onePage', STEPS, 3000)
  scenarios.health = healthScenario(steppedTotal(STEPS))
} else if (SCENARIO === 'exports') {
  // 60 s of the mix alone, then 1, 2 and 4 staff each downloading EXPORT again as soon as the last one arrives
  const total = 4 * STEP_S
  scenarios.base = { executor: 'constant-arrival-rate', exec: 'mix', rate: MIX_RATE, timeUnit: '1s', duration: `${total}s`, preAllocatedVUs: 20, maxVUs: 1000 }
  scenarios.exporters = { executor: 'ramping-vus', exec: 'exporter', startVUs: 0, startTime: `${STEP_S}s`, gracefulRampDown: '0s',
    stages: [{ target: 1, duration: '0s' }, { target: 1, duration: `${STEP_S}s` }, { target: 2, duration: '0s' }, { target: 2, duration: `${STEP_S}s` }, { target: 4, duration: '0s' }, { target: 4, duration: `${STEP_S}s` }] }
  scenarios.health = healthScenario(total)
} else if (SCENARIO === 'login') {
  scenarios.main = arrivals('loginPage', STEPS, 3000)
  scenarios.base = { executor: 'constant-arrival-rate', exec: 'mix', rate: MIX_RATE, timeUnit: '1s', duration: `${steppedTotal(STEPS)}s`, preAllocatedVUs: 20, maxVUs: 1000 }
  scenarios.health = healthScenario(steppedTotal(STEPS))
} else throw new Error(`Unknown SCENARIO ${SCENARIO}`)

export const options = {
  scenarios,
  // Results go to the CSV run.ts asks for; only the tags the analysis reads, so the file stays small
  systemTags: ['status', 'method', 'name', 'scenario', 'expected_response', 'error_code'],
  discardResponseBodies: false,
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  // Stop a stepped run once it is clearly broken, so the last step isn't minutes of timeouts
  thresholds: SCENARIO === 'mix' || SCENARIO === 'page' || SCENARIO === 'login'
    ? { 'http_req_failed{scenario:main}': [{ threshold: 'rate<0.2', abortOnFail: true, delayAbortEval: '20s' }] }
    : {},
}

// The step every request belongs to, from the time since the test began (all scenarios start together): in a stepped
// run, the arrival step; in the exports run, the phase (0, 1, 2 or 4 staff exporting)
function stepTag() {
  const t = exec.instance.currentTestRunDuration / 1000
  if (SCENARIO === 'exports') return String(Math.min(3, Math.floor(t / STEP_S)))
  return String(Math.min(STEPS.length - 1, Math.floor(t / (RAMP_S + STEP_S))))
}

export function mix(data) {
  const name = mixPage()
  exec.vu.metrics.tags.step = stepTag()
  timed(name, () => PAGES[name](), data)
}
export function onePage() {
  exec.vu.metrics.tags.step = stepTag()
  timed(PAGE, () => PAGES[PAGE]())
}
export function loginPage() {
  exec.vu.metrics.tags.step = stepTag()
  timed('login', () => PAGES.login())
}
export function exporter() {
  exec.vu.metrics.tags.step = stepTag()
  timed(EXPORT, () => PAGES[EXPORT]())
}
export function health() {
  exec.vu.metrics.tags.step = stepTag()
  const res = http.get(`${BASE}/api/health`, { ...T, headers: { 'X-Forwarded-For': '198.18.255.1' }, tags: { page: 'health', name: '/api/health' } })
  check(res, { 'health 200': (r) => r.status === 200 }, { page: 'health' })
}
export function smoke() {
  for (const name of Object.keys(PAGES)) {
    const start = Date.now()
    const ok = PAGES[name]() !== false
    console.log(`smoke ${name}: ${ok ? 'ok' : 'FAILED'} ${Date.now() - start} ms`)
  }
}

export function handleSummary(data) {
  return { [`${__ENV.OUT_DIR || '.tmp/load'}/summary.json`]: JSON.stringify(data, null, 1) }
}
