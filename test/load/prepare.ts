// Run by run.ts on a fresh academic_perf clone, before the server starts. Gives every account the load test signs in
// as one known password, opens a real session for each (createSession, so the first page view doesn't log in), and
// writes what k6 needs to .tmp/load/accounts.json (mode 600): the cookies and, per account, the records its pages open.
// Needs COOKIE_SECURE=true like production, so the cookie is __Host-sid.
import { mkdirSync, writeFileSync } from 'node:fs'
import { PASSWORD, prepare } from '../perf/accounts.ts'

const { sql, ids, end } = await prepare() // staff accounts, document settings, the largest records (test/perf)
const { db } = await import('../../src/db/client.ts')
const { hashPassword } = await import('../../src/lib/passwords.ts')
const { insertAccount } = await import('../../src/modules/users/service.ts')
const { createSession, SESSION_COOKIE } = await import('../../src/modules/auth/sessions.ts')

const STUDENTS = Number(process.env.LOAD_STUDENTS ?? 600)
const hash = await hashPassword(PASSWORD)

// More staff than SPI has, so their pages aren't all one account's: 6 Staf Akademik, 3 Pimpinan
for (let i = 1; i <= 6; i++) await db.transaction((tx) => insertAccount(tx, { name: `Load staf ${i}`, email: `load-staf-${i}@perf.local`, roles: ['staf_akademik'], passwordHash: hash }, { id: null, ip: null }))
for (let i = 1; i <= 3; i++) await db.transaction((tx) => insertAccount(tx, { name: `Load pimpinan ${i}`, email: `load-pimpinan-${i}@perf.local`, roles: ['pimpinan'], passwordHash: hash }, { id: null, ip: null }))

const term = ids.term
// Students who can sign in: those with classes this semester first (In house), then the rest (Training, magang, Cuti,
// Lulus), the most enrollments first
const students = await sql`
  select u.id as user_id, u.email, s.nim from users u
  join students s on s.user_id = u.id join student_profiles p on p.student_id = s.id
  join current_periods cp on cp.student_profile_id = p.id
  left join enrollments e on e.student_profile_id = p.id
  left join class_offerings o on o.id = e.offering_id and o.term_id = ${term.id}
  where u.is_active and cp.status not in ('keluar', 'naik_program')
  group by u.id, s.nim order by count(o.id) desc, count(e.id) desc, u.id limit ${STUDENTS}`
// Every dosen teaching this semester, with their classes and, per class, the held meeting with the most absensi marks
const dosen = await sql`
  select u.id as user_id, u.email, json_agg(distinct o.id) as offering_ids from users u
  join offering_lecturers l on l.user_id = u.id join class_offerings o on o.id = l.offering_id and o.term_id = ${term.id}
  group by u.id order by u.id`
const meetings = await sql`
  select distinct on (m.offering_id) m.offering_id, m.id, json_agg(json_build_object('studentProfileId', a.student_profile_id, 'status', a.status)) as marks
  from class_meetings m join meeting_attendance a on a.meeting_id = m.id join class_offerings o on o.id = m.offering_id and o.term_id = ${term.id}
  group by m.offering_id, m.id order by m.offering_id, count(*) desc, m.date desc`
const meetingOf = new Map(meetings.map((m) => [m.offering_id as string, { id: m.id as string, marks: m.marks }]))
const staff = await sql`
  select u.id as user_id, u.email, r.role from users u join user_roles r on r.user_id = u.id
  where u.email like 'load-%@perf.local' or u.email like 'perf-%@perf.local' order by u.email`

await sql`update users set password_hash = ${hash}, must_change_password = false, password_set_at = now()
  where id in ${sql([...students, ...dosen, ...staff].map((r) => r.user_id as string))}`

const cookie = async (userId: string) => {
  const { token } = await createSession(userId, { ip: null, userAgent: 'k6 load test' })
  return `${SESSION_COOKIE}=${token}`
}

// Records the staff pages open: students to look up (a mix of statuses), kelas, classes, and the Lulus students with a
// history for the transkrip
const lookups = {
  termId: term.id as string,
  studentIds: (await sql`select student_profile_id as id from current_periods order by md5(student_profile_id::text) limit 300`).map((r) => r.id as string),
  kelasIds: (await sql`select distinct o.cohort_id as id from class_offerings o where o.term_id = ${term.id}`).map((r) => r.id as string),
  offeringIds: (await sql`select id from class_offerings where term_id = ${term.id} order by id`).map((r) => r.id as string),
  lulusIds: (await sql`select cp.student_profile_id as id from current_periods cp join enrollments e on e.student_profile_id = cp.student_profile_id where cp.status = 'lulus' group by 1 order by count(*) desc limit 20`).map((r) => r.id as string),
  biggestOffering: ids.offering.id as string,
  biggestKelas: ids.kelas.id as string,
}

const out = {
  password: PASSWORD,
  lookups,
  staff: await Promise.all(staff.map(async (s) => ({ role: s.role as string, email: s.email as string, cookie: await cookie(s.user_id) }))),
  dosen: await Promise.all(dosen.map(async (d) => {
    const offerings = (d.offering_ids as string[]).filter((o) => meetingOf.has(o))
    return { email: d.email as string, cookie: await cookie(d.user_id), offerings: offerings.map((o) => ({ id: o, meeting: meetingOf.get(o)! })) }
  })),
  students: await Promise.all(students.map(async (s) => ({ email: s.email as string, nim: s.nim as string | null, cookie: await cookie(s.user_id) }))),
}
mkdirSync('.tmp/load', { recursive: true })
writeFileSync('.tmp/load/accounts.json', JSON.stringify(out), { mode: 0o600 })
console.log(`accounts: ${out.staff.length} staff, ${out.dosen.length} dosen (${out.dosen.filter((d) => d.offerings.length).length} with a held meeting), ${out.students.length} students`)
await end()
