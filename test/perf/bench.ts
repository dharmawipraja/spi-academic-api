// Times every read route, login, the previews and two saves that change nothing, on academic_perf fresh from the template.
//   node test/perf/bench.ts <label> [runs]    writes docs/superpowers/2026-12-17-endpoints/<label>.json
//   node test/perf/bench.ts setup             a fresh academic_perf with the accounts, to profile one route on
// In process through app.request, as the tests do, so the time is the API's own (middleware, handler, database,
// serializing the body) without a socket. Each route: 2 warm-up calls, then <runs> timed ones, one at a time. The
// queries are counted the way the access line counts them (lib/query-count.ts).
import { mkdirSync, writeFileSync } from 'node:fs'
import { OUT_DIR, prepare, PASSWORD, summarize } from './accounts.ts'
import type { Call, Result, Role } from './accounts.ts'
import { RUN, runOn } from './env.ts'

type Route = Call & { name: string; role: Role | null }

async function measure(out: string, runs: number) {
  const { ids, ok, end, sql } = await prepare()
  const { term, dosen, student, offering, meeting, kelas, gelombang, training, lulus, dosenClass, course } = ids
  const enrolled = await sql`select id from enrollments where offering_id = ${offering.id} and left_at is null order by id`
  const marks = await sql`select student_profile_id, status from meeting_attendance where meeting_id = ${meeting.id} order by student_profile_id`
  // A week of the Kalender: the week of the seed's today
  const from = '2026-11-30', to = '2026-12-06'
  const s = student.profile_id

  const routes: Route[] = [
    { name: 'Saya (sign-in check)', role: 'staf', path: '/api/auth/me' },
    { name: 'Login (argon2)', role: null, method: 'POST', path: '/api/auth/login', body: { identifier: 'perf-staf@perf.local', password: PASSWORD } },
    { name: 'Audit log, first page of 100', role: 'admin', path: '/api/audit-logs?pageSize=100' },
    { name: 'Audit log, one actor', role: 'admin', path: `/api/audit-logs?pageSize=100&actorId=${dosen.id}` },
    { name: 'Kelas list', role: 'staf', path: '/api/cohorts?pageSize=100' },
    { name: 'Rekap absensi kelas', role: 'staf', path: `/api/cohorts/${kelas.id}/attendance-summary?termId=${term.id}` },
    { name: 'Rekap absensi kelas, Excel', role: 'staf', path: `/api/cohorts/${kelas.id}/attendance-summary/export?termId=${term.id}` },
    { name: 'Buat kelas kuliah plan', role: 'staf', path: `/api/class-offerings/plan?termId=${term.id}` },
    { name: 'Kelas kuliah list, 100', role: 'staf', path: `/api/class-offerings?termId=${term.id}&pageSize=100` },
    { name: 'Kelas kuliah, Excel', role: 'staf', path: `/api/class-offerings/export?termId=${term.id}` },
    { name: 'One class, Excel', role: 'staf', path: `/api/class-offerings/${offering.id}/export` },
    { name: 'One class', role: 'staf', path: `/api/class-offerings/${offering.id}` },
    { name: 'One class, meetings', role: 'staf', path: `/api/class-offerings/${offering.id}/meetings` },
    { name: 'One class, rekap absensi', role: 'staf', path: `/api/class-offerings/${offering.id}/attendance-summary` },
    { name: 'One class, nilai sheet', role: 'staf', path: `/api/class-offerings/${offering.id}/nilai` },
    { name: 'One class, nilai template', role: 'staf', path: `/api/class-offerings/${offering.id}/nilai/template` },
    { name: 'Mata kuliah list', role: 'staf', path: '/api/courses?pageSize=100' },
    { name: 'Kurikulum list', role: 'staf', path: '/api/curriculum-packages?pageSize=100' },
    { name: 'Kurikulum, Excel', role: 'staf', path: '/api/curriculum-packages/export' },
    { name: 'Pegawai list', role: 'admin', path: '/api/employees?pageSize=100' },
    { name: 'Pegawai, Excel', role: 'admin', path: '/api/employees/export' },
    { name: 'Wisuda waiting list', role: 'staf', path: '/api/graduation-candidates/waiting' },
    { name: 'Wisuda waiting, Excel', role: 'staf', path: '/api/graduation-candidates/waiting/export' },
    { name: 'Wisuda batal list', role: 'staf', path: '/api/graduation-candidates/batal' },
    { name: 'Gelombang list', role: 'staf', path: '/api/graduation-rounds' },
    { name: 'Gelombang candidates', role: 'staf', path: `/api/graduation-rounds/${gelombang.id}/candidates` },
    { name: 'Gelombang, Excel', role: 'staf', path: `/api/graduation-rounds/${gelombang.id}/export` },
    { name: 'Jurusan list', role: 'staf', path: '/api/jurusan' },
    { name: 'Ruang list', role: 'staf', path: '/api/rooms' },
    { name: 'Dosen options', role: 'staf', path: `/api/lecturers?pageSize=100&courseId=${course.id}` },
    { name: 'Meeting absensi', role: 'staf', path: `/api/class-meetings/${meeting.id}/attendance` },
    { name: 'Kalender, one week', role: 'staf', path: `/api/class-meetings?termId=${term.id}&from=${from}&to=${to}` },
    { name: 'Laporan preview', role: 'staf', path: `/api/magang/laporan/preview?studentProfileId=${training.id}` },
    { name: 'Beranda mahasiswa, meetings ahead', role: 'mahasiswa', path: '/api/me/meetings-ahead' },
    { name: 'Absensi saya', role: 'mahasiswa', path: '/api/me/absensi' },
    { name: 'KRS saya', role: 'mahasiswa', path: '/api/me/krs' },
    { name: 'Data diri', role: 'mahasiswa', path: '/api/me/data-diri' },
    { name: 'Nilai saya', role: 'mahasiswa', path: '/api/me/nilai-saya' },
    { name: 'Magang saya', role: 'mahasiswa', path: '/api/me/magang' },
    { name: 'Wisuda saya', role: 'mahasiswa', path: '/api/me/graduation' },
    { name: 'Beranda dosen, meetings', role: 'dosen', path: '/api/me/meetings' },
    { name: 'Dosen teaching meetings', role: 'dosen', path: '/api/me/teaching-meetings' },
    { name: 'Dosen teaching', role: 'dosen', path: '/api/me/teaching' },
    { name: 'Dosen supervised students', role: 'dosen', path: '/api/me/supervised-students' },
    { name: 'Dosen Nilai list, 100', role: 'dosen', path: '/api/me/nilai-students?pageSize=100' },
    { name: 'Dosen one class', role: 'dosen', path: `/api/class-offerings/${dosenClass.id}` },
    { name: 'Dosen one class, nilai sheet', role: 'dosen', path: `/api/class-offerings/${dosenClass.id}/nilai` },
    { name: 'Overview (Pimpinan)', role: 'pimpinan', path: '/api/overview' },
    { name: 'Mitra list', role: 'staf', path: '/api/partners?pageSize=100' },
    { name: 'Mitra options', role: 'staf', path: '/api/partners/options?pageSize=100' },
    { name: 'Settings', role: 'staf', path: '/api/settings' },
    { name: 'Mahasiswa list, default', role: 'staf', path: '/api/students' },
    { name: 'Mahasiswa list, 100 by name', role: 'staf', path: '/api/students?pageSize=100&sort=name&dir=asc' },
    { name: 'Mahasiswa list, search', role: 'staf', path: '/api/students?pageSize=100&search=a' },
    { name: 'Mahasiswa facets', role: 'staf', path: '/api/students/facets' },
    { name: 'Mahasiswa count', role: 'staf', path: '/api/students/count' },
    { name: 'Mahasiswa, Excel (all)', role: 'staf', path: '/api/students/export' },
    { name: 'Transkrip, Word', role: 'staf', path: `/api/students/${lulus.id}/documents/transkrip?format=docx` },
    { name: 'Transkrip, PDF', role: 'staf', path: `/api/students/${lulus.id}/documents/transkrip?format=pdf` },
    { name: 'Sertifikat kelulusan, PDF', role: 'staf', path: `/api/students/${lulus.id}/documents/sertifikat-kelulusan?format=pdf` },
    { name: 'Lulus student transkrip view', role: 'staf', path: `/api/students/${lulus.id}/transkrip` },
    { name: 'Mahasiswa course nilai', role: 'staf', path: `/api/students/${s}/course-nilai` },
    { name: 'Mahasiswa nilai', role: 'staf', path: `/api/students/${s}/nilai` },
    { name: 'Mahasiswa transkrip', role: 'staf', path: `/api/students/${s}/transkrip` },
    { name: 'Mahasiswa detail', role: 'staf', path: `/api/students/${s}` },
    { name: 'Mahasiswa prior grades', role: 'staf', path: `/api/students/${s}/prior-grades` },
    { name: 'Mahasiswa history', role: 'staf', path: `/api/students/${s}/history` },
    { name: 'Mahasiswa changes', role: 'staf', path: `/api/students/${s}/changes?pageSize=100` },
    { name: 'Semester list', role: 'staf', path: '/api/terms' },
    { name: 'Tutup semester preview', role: 'staf', path: `/api/terms/${term.id}/close-preview` },
    { name: 'Pengguna list', role: 'admin', path: '/api/users?pageSize=100' },
    { name: 'Status massal preview, every In house', role: 'staf', method: 'POST', path: '/api/students/bulk-status/preview', body: { target: { filter: { status: ['in_house'] } }, status: 'cuti', reason: 'Perf' } },
    { name: 'Aktifkan akun login preview, all', role: 'staf', method: 'POST', path: '/api/students/login-activation/preview', body: { target: { filter: {} } } },
    { name: 'Save meeting absensi (same marks)', role: 'staf', method: 'PUT', path: `/api/class-meetings/${meeting.id}/attendance`, body: { materi: 'Perf', metode: 'Perf', statuses: marks.map((m) => ({ studentProfileId: m.student_profile_id, status: m.status })) } },
    { name: 'Save nilai sheet (same scores)', role: 'staf', method: 'PUT', path: `/api/class-offerings/${offering.id}/nilai`, body: { rows: enrolled.map((e) => ({ enrollmentId: e.id, scores: {} })) } },
  ]

  const results: Result[] = []
  for (const r of routes) {
    await ok(r.role, r)
    await ok(r.role, r)
    const runsOf = []
    for (let i = 0; i < runs; i++) runsOf.push(await ok(r.role, r))
    // PERF_SAVE_DIR: each JSON answer, to diff a change's answers against the code before it
    if (process.env.PERF_SAVE_DIR && runsOf.at(-1)?.text) writeFileSync(`${process.env.PERF_SAVE_DIR}/${r.name.replace(/[^\w]+/g, '-')}.json`, JSON.stringify(JSON.parse(runsOf.at(-1)!.text), null, 1))
    results.push(summarize(r.name, `${r.method ?? 'GET'} ${r.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id').split('?')[0]}`, runsOf))
    process.stdout.write('.')
  }
  writeFileSync(out, JSON.stringify(results, null, 2) + '\n')
  await end()
}


const [mode, ...rest] = process.argv.slice(2)
if (mode === 'measure') await measure(rest[0]!, Number(rest[1]))
else if (mode === 'prepare') await (await prepare()).end()
else if (mode === 'setup') {
  // A fresh clone with the accounts, for profiling one route (one.ts, statements.sh)
  runOn(RUN, 'test/perf/seed.ts', ['clone'])
  runOn(RUN, 'test/perf/bench.ts', ['prepare'])
} else {
  const label = mode
  if (!label) throw new Error('node test/perf/bench.ts <label> [runs]')
  const runs = String(Number(rest[0] ?? 20))
  mkdirSync(OUT_DIR, { recursive: true })
  runOn(RUN, 'test/perf/seed.ts', ['clone', ...(process.env.PERF_DB_SET ? process.env.PERF_DB_SET.split(',') : [])])
  runOn(RUN, 'test/perf/bench.ts', ['measure', `${OUT_DIR}/${label}.json`, runs], process.env.PERF_SAVE_DIR ? { PERF_SAVE_DIR: process.env.PERF_SAVE_DIR } : {})
  console.log(`\n${OUT_DIR}/${label}.json`)
}
