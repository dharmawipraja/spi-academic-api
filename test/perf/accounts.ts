// What both benches need on a fresh academic_perf: the app, a signed-in cookie per role, the records the routes are
// called on (the largest realistic case of each), and a timed call that counts queries as the access line does.
import postgres from 'postgres'

export const OUT_DIR = 'docs/superpowers/2026-12-17-endpoints'
export const PASSWORD = 'perf-password-1'
export type Role = 'admin' | 'staf' | 'pimpinan' | 'dosen' | 'mahasiswa'
export type Call = { method?: 'GET' | 'POST' | 'PUT'; path: string; body?: unknown; form?: () => Promise<FormData> }
export type Timed = { status: number; bytes: number; queries: number; ms: number; text: string }
export type Result = { name: string; route: string; status: number; bytes: number; queries: number; medianMs: number; p95Ms: number; minMs: number; runsMs: number[] }

export async function prepare() {
  const { createApp } = await import('../../src/app.ts')
  const { db } = await import('../../src/db/client.ts')
  const { countingQueries } = await import('../../src/lib/query-count.ts')
  const { hashPassword } = await import('../../src/lib/passwords.ts')
  const { insertAccount } = await import('../../src/modules/users/service.ts')
  const app = createApp()
  const sql = postgres(process.env.DATABASE_OWNER_URL!, { onnotice: () => {} })
  const [here] = await sql`select current_database() as name`
  if (!/_perf$/.test(String(here?.name))) throw new Error('Not on academic_perf')
  const one = async (q: Promise<postgres.RowList<postgres.Row[]>>) => {
    const [row] = await q
    if (!row) throw new Error('A record the bench needs is missing')
    return row
  }

  // Accounts: one per staff role, the dosen with the most classes, and the In house student with the most enrollments
  const hash = await hashPassword(PASSWORD)
  const emails: Record<Role, string> = { admin: 'perf-admin@perf.local', staf: 'perf-staf@perf.local', pimpinan: 'perf-pimpinan@perf.local', dosen: '', mahasiswa: '' }
  const roleOf = { admin: 'admin_sistem', staf: 'staf_akademik', pimpinan: 'pimpinan' } as const
  for (const r of ['admin', 'staf', 'pimpinan'] as const) {
    await db.transaction((tx) => insertAccount(tx, { name: `Perf ${r}`, email: emails[r], roles: [roleOf[r]], passwordHash: hash }, { id: null, ip: null }))
  }
  const term = await one(sql`select id, academic_year, kind from terms where is_active`)
  const dosen = await one(sql`select u.id, u.email from users u join offering_lecturers l on l.user_id = u.id join class_offerings o on o.id = l.offering_id where o.term_id = ${term.id} group by u.id order by count(*) desc limit 1`)
  emails.dosen = dosen.email
  const student = await one(sql`
    select p.id as profile_id, u.email from student_profiles p join students s on s.id = p.student_id join users u on u.id = s.user_id
    join current_periods cp on cp.student_profile_id = p.id join enrollments e on e.student_profile_id = p.id
    where cp.status = 'in_house' group by p.id, u.email order by count(*) desc limit 1`)
  emails.mahasiswa = student.email
  await sql`update users set password_hash = ${hash}, must_change_password = false, password_set_at = now() where email in ${sql(Object.values(emails))}`

  const cookies = new Map<Role, string>()
  for (const [role, identifier] of Object.entries(emails) as [Role, string][]) {
    const res = await app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' }, body: JSON.stringify({ identifier, password: PASSWORD }) })
    if (res.status !== 200) throw new Error(`login ${role}: ${res.status} ${await res.text()}`)
    cookies.set(role, res.headers.get('set-cookie')!.split(';')[0]!)
  }

  const timed = async (role: Role | null, c: Call): Promise<Timed> => {
    const headers: Record<string, string> = { Origin: 'http://localhost:5173', ...(role ? { Cookie: cookies.get(role)! } : {}) }
    const body = c.form ? await c.form() : c.body === undefined ? undefined : JSON.stringify(c.body)
    if (c.body !== undefined) headers['Content-Type'] = 'application/json'
    const start = performance.now()
    const { result, queries } = await countingQueries(async () => {
      const res = await app.request(c.path, { method: c.method ?? (body ? 'POST' : 'GET'), headers, ...(body ? { body } : {}) })
      const bytes = new Uint8Array(await res.arrayBuffer())
      return { status: res.status, bytes: bytes.byteLength, text: res.headers.get('content-type')?.includes('json') ? new TextDecoder().decode(bytes) : '' }
    })
    return { ...result, queries, ms: performance.now() - start }
  }
  const ok = async (role: Role | null, c: Call): Promise<Timed> => {
    const r = await timed(role, c)
    if (r.status >= 300) throw new Error(`${c.method ?? 'GET'} ${c.path}: ${r.status} ${r.text.slice(0, 300)}`)
    return r
  }

  // The document settings, as an Admin Sistem saves them once: the transkrip and sertifikat need them confirmed
  const settings = JSON.parse((await ok('admin', { path: '/api/settings' })).text)
  const keys = ['schoolNameId', 'schoolShortName', 'schoolNameEn', 'licenseNumber', 'city', 'directorName', 'headOfEducationName', 'jurusanLabel', 'programNameD1', 'programNameD2', 'programNameD3', 'nextCertificateNumber']
  const filled = Object.fromEntries(keys.map((k) => [k, settings[k] ?? (k === 'nextCertificateNumber' ? 1 : `Perf ${k}`)]))
  await ok('admin', { method: 'PUT', path: '/api/settings', body: filled })

  // The largest realistic case of each: the busiest class and kelas, its held meeting with the most absensi, the
  // student with the longest history, a student in Training, a Lulus student, the dosen's busiest class
  const offering = await one(sql`select o.id, count(*)::int as students from class_offerings o join enrollments e on e.offering_id = o.id where o.term_id = ${term.id} group by o.id order by count(*) desc limit 1`)
  const ids = {
    term,
    dosen,
    student,
    offering,
    meeting: await one(sql`select m.id, count(*)::int as marks from class_meetings m join meeting_attendance a on a.meeting_id = m.id where m.offering_id = ${offering.id} group by m.id order by count(*) desc, m.date desc limit 1`),
    kelas: await one(sql`select o.cohort_id as id, count(*)::int as enrollments from class_offerings o join enrollments e on e.offering_id = o.id where o.term_id = ${term.id} group by o.cohort_id order by count(*) desc limit 1`),
    gelombang: await one(sql`select round_id as id, count(*)::int as entries from wisuda_entries group by round_id order by count(*) desc limit 1`),
    training: await one(sql`select student_profile_id as id from current_periods where status = 'training' order by student_profile_id limit 1`),
    // A Lulus entry with a class history (test/perf/seed.ts gives 20 of them one)
    lulus: await one(sql`select cp.student_profile_id as id, count(*)::int as enrollments from current_periods cp join enrollments e on e.student_profile_id = cp.student_profile_id where cp.status = 'lulus' group by 1 order by count(*) desc, 1 limit 1`),
    dosenClass: await one(sql`select o.id from class_offerings o join offering_lecturers l on l.offering_id = o.id join enrollments e on e.offering_id = o.id where l.user_id = ${dosen.id} and o.term_id = ${term.id} group by o.id order by count(*) desc limit 1`),
    course: await one(sql`select course_id as id from class_offerings where id = ${offering.id}`),
    studentHistory: await one(sql`select count(*)::int as enrollments from enrollments where student_profile_id = ${student.profile_id}`),
  }
  const end = async () => {
    await sql.end()
    await db.$client.end()
  }
  return { app, sql, cookies, ids, timed, ok, end }
}

const round = (n: number) => Math.round(n * 10) / 10
export function summarize(name: string, route: string, runs: { status: number; bytes: number; queries: number; ms: number }[]): Result {
  const ms = runs.map((t) => t.ms).sort((a, b) => a - b)
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]!
  const last = runs.at(-1)!
  return { name, route, status: last.status, bytes: last.bytes, queries: last.queries, medianMs: round(at(0.5)), p95Ms: round(at(0.95)), minMs: round(ms[0]!), runsMs: runs.map((t) => round(t.ms)) }
}
