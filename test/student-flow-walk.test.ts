// Random sequences of staff actions on the mahasiswa flow, with the rules checked in the database after every step.
// Seeded, so a failure names the seed and step that reproduce it. The suite runs a short walk; before a release run a
// long one: WALK_SEEDS=24 WALK_STEPS=1000 pnpm vitest run test/student-flow-walk.test.ts
import { expect, test } from 'vitest'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { call, cookieFor, createUser, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeTerm, ownerDb, sheetFile, upload } from './helpers.ts'
import { STUDENT_COLUMNS } from '../src/modules/students/service.ts'

const app = createApp()
const SEEDS = Number(process.env.WALK_SEEDS ?? 3)
const STEPS = Number(process.env.WALK_STEPS ?? 250)
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])

// mulberry32: small seeded generator
const rng = (seed: number) => () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

type Row = Record<string, any>
const q = async (s: ReturnType<typeof sql>): Promise<Row[]> => [...(await ownerDb.execute(s))] as Row[]

// Each returns the rows that break a rule; all must stay empty
const RULES: Record<string, () => Promise<Row[]>> = {
  'Lulus without a wisuda record, or a wisuda record on a student who is not Lulus': () => q(sql`
    select p.nim, p.study_status, c.status from student_profiles p full join graduation_candidates c on c.student_profile_id = p.id
    where (p.study_status = 'lulus') <> (c.id is not null)`),
  'a candidate still calon, wisuda or tidak_ikut inside a closed round': () => q(sql`
    select c.id, c.status from graduation_candidates c join graduation_rounds r on r.id = c.round_id
    where r.closed_at is not null and c.status <> 'sudah_diwisuda'`),
  'sudah_diwisuda outside a closed round': () => q(sql`
    select c.id from graduation_candidates c left join graduation_rounds r on r.id = c.round_id
    where c.status = 'sudah_diwisuda' and (r.id is null or r.closed_at is null)`),
  'Wisuda or Sudah diwisuda without the wisuda fee ticked': () => q(sql`
    select id, status from graduation_candidates where status in ('wisuda', 'sudah_diwisuda') and fee_paid_at is null`),
  'a student who went through a closed round but has no Status alumni': () => q(sql`
    select distinct p.nim from graduation_results g join student_profiles p on p.id = g.student_profile_id where p.alumni_status is null`),
  'a round result that disagrees with the candidate (diwisuda in the results, something else now)': () => q(sql`
    select p.nim, c.status from graduation_results g join graduation_candidates c on c.student_profile_id = g.student_profile_id
    join student_profiles p on p.id = c.student_profile_id where g.outcome = 'sudah_diwisuda' and c.status <> 'sudah_diwisuda'`),
  'Training without a tempat OJT or a pembimbing': () => q(sql`
    select nim from student_profiles where study_status = 'training' and (ojt_partner_id is null or supervisor_id is null)`),
  'a reason kept on a status that is not Cuti or Keluar': () => q(sql`
    select nim, study_status from student_profiles where status_reason is not null and study_status not in ('cuti', 'keluar')`),
  'Lulus with no day': () => q(sql`select nim from student_profiles where study_status = 'lulus' and status_since is null`),
  'one person with two profiles in In house, Training or Cuti': () => q(sql`
    select user_id from student_profiles where study_status in ('in_house', 'training', 'cuti') group by user_id having count(*) > 1`),
  'one NIM held by two people': () => q(sql`select nim from student_profiles group by nim having count(distinct user_id) > 1`),
  'Training under a pembimbing who is not an active dosen': () => q(sql`
    select p.nim from student_profiles p where p.study_status = 'training' and not exists (
      select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = p.supervisor_id and u.is_active)`),
  'a class of the term under way, or a later one, held in a kelas the student is not in': () => q(sql`
    select p.nim from enrollments e join class_offerings o on o.id = e.offering_id join terms t on t.id = o.term_id join student_profiles p on p.id = e.student_profile_id
    where t.academic_year * 2 + (t.kind = 'genap')::int >= (select a.academic_year * 2 + (a.kind = 'genap')::int from terms a where a.is_active)
    and not exists (select 1 from cohort_memberships m where m.student_profile_id = e.student_profile_id and m.cohort_id = o.cohort_id and m.ended_at is null)`),
  'two classes of one course in one term for one student': () => q(sql`
    select e.student_profile_id from enrollments e join class_offerings o on o.id = e.offering_id group by e.student_profile_id, o.term_id, o.course_id having count(*) > 1`),
  'a student in two kelas at once, or in a kelas of another program': () => q(sql`
    select p.nim from cohort_memberships m join cohorts c on c.id = m.cohort_id join student_profiles p on p.id = m.student_profile_id where m.ended_at is null
    and (c.jurusan_id <> p.jurusan_id or c.level <> p.level or c.intake_year <> p.intake_year
      or exists (select 1 from cohort_memberships o where o.student_profile_id = m.student_profile_id and o.ended_at is null and o.id <> m.id))`),
  'a student changed without an audit row': () => q(sql`
    select p.nim from student_profiles p where p.updated_at > p.created_at
    and not exists (select 1 from audit_logs a where a.entity_id = p.id::text and a.entity_type = 'student')
    and not exists (select 1 from graduation_candidates c join audit_logs a on a.entity_id = c.id::text where c.student_profile_id = p.id)`),
}

test(`random walks keep every rule (${SEEDS} seeds x ${STEPS} steps)`, async () => {
  const tally = new Map<string, number>()
  const reached = new Set<string>()
  const fbs = await jurusanId('FBS')
  const hk = await jurusanId('HK')
  const LEVELS = ['d1', 'd2', 'd3'] as const
  // One semester under way, one already over and one made ahead; every program has a paket for semester 1
  const termNow = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
  const termPast = await makeTerm({ academicYear: 2026, kind: 'genap' })
  const termNext = await makeTerm({ academicYear: 2027, kind: 'genap' })
  const courseIds = [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id]
  for (const jurusan of ['FBS', 'HK']) for (const level of LEVELS) await makePackage({ jurusan, level, semester: 1, courseIds })
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const PAST = '2020-06-01T02:00:00.000Z'
  const FUTURE = '2099-06-12T01:00:00.000Z'
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed)
    const int = (n: number) => Math.floor(r() * n)
    const pick = <T>(xs: T[]): T | undefined => xs[int(xs.length)]
    const some = <T>(xs: T[]): T[] => xs.filter(() => r() < 0.3).slice(0, 5)
    const cookie = await cookieFor(app)
    const dosen1 = await makeDosen({ name: `Dosen ${seed}` })
    // The second pembimbing is switched off and on during the walk
    const dosen2 = await makeDosen({ name: `Dosen ${seed} B` })
    const kelas: { id: string; jurusanId: string; level: string }[] = []
    for (const [jurusan, jurusanId] of [['FBS', fbs], ['HK', hk]] as const) for (const level of LEVELS) for (const half of ['A', 'B']) {
      kelas.push({ id: (await makeCohort({ jurusan, level, intakeYear: 2026, label: `${seed.toString(36).toUpperCase().padStart(2, '0')}${half}` })).id, jurusanId, level })
    }
    const kelasOf = (jurusanId: string, level: string) => kelas.filter((k) => k.jurusanId === jurusanId && k.level === level)
    const partner = await makePartner(`Hotel ${seed}`)
    const post = (path: string, json?: unknown) => call(app, 'POST', path, { cookie, json })
    const patch = (path: string, json: unknown) => call(app, 'PATCH', path, { cookie, json })
    let n = 0
    const students = () => q(sql`select p.id, p.nim, p.study_status as status, p.level, p.jurusan_id, p.total_fee from student_profiles p join users u on u.id = p.user_id where u.name like ${`W${seed}-%`}`)
    const cands = () => q(sql`select c.id, c.status, c.student_profile_id, c.round_id from graduation_candidates c join student_profiles p on p.id = c.student_profile_id join users u on u.id = p.user_id where u.name like ${`W${seed}-%`}`)
    const openRound = async () => (await q(sql`select id from graduation_rounds where closed_at is null`))[0]
    const reason = () => (r() < 0.9 ? 'Alasan uji' : '')

    const actions: [number, string, () => Promise<Response | undefined>][] = [
      [10, 'create', async () => { const level = pick([...LEVELS])!; const jur = pick([fbs, hk])!; return post('/api/students', {
        nim: `W${seed}X${++n}`, name: `W${seed}-${n}`, gender: r() < 0.5 ? 'l' : 'p', intakeYear: 2026, level, jurusanId: jur,
        ...(r() < 0.4 ? { cohortId: pick(kelasOf(jur, level))!.id } : {}),
        ...(r() < 0.6 ? { totalFee: 1000, paidAmount: r() < 0.7 ? 1000 : 400 } : {}),
        ...(r() < 0.15 ? { status: pick(['training', 'cuti', 'keluar']), statusReason: reason() || undefined, ...(r() < 0.5 ? { ojtPartnerId: partner.id, supervisorId: pick([dosen1, dosen2])!.id } : {}) } : {}),
      }) }],
      // Mostly a kelas of the student's own program; now and then no kelas, or one that does not fit
      [7, 'kelas-move', async () => { const s = pick(await students()); if (!s) return
        const to = r() < 0.15 ? null : r() < 0.1 ? pick(kelas)!.id : pick(kelasOf(s.jurusan_id, s.level))!.id
        return patch(`/api/students/${s.id}`, { cohortId: to }) }],
      [5, 'buat-kelas-kuliah', async () => post('/api/class-offerings/generate', {
        termId: pick([termNow, termNow, termNext, termPast])!.id,
        cohorts: [...new Set([pick(kelas)!.id, pick(kelas)!.id, pick(kelas)!.id])].map((cohortId) => ({ cohortId, semester: 1 })) })],
      [3, 'dosen-off-on', async () => call(app, 'PATCH', `/api/users/${dosen2.id}`, { cookie: admin, json: { isActive: r() < 0.5 } })],
      [8, 'status', async () => { const s = pick(await students()); if (!s) return; const st = pick(['in_house', 'training', 'cuti', 'keluar'])!
        return patch(`/api/students/${s.id}`, { status: st, ...(r() < 0.8 ? { statusReason: reason() || undefined } : {}), ...(r() < 0.3 ? { statusSince: '2026-01-15' } : {}), ...(r() < 0.4 ? { ojtPartnerId: partner.id, supervisorId: pick([dosen1, dosen2])!.id } : {}) }) }],
      [3, 'date-or-reason-only', async () => { const s = pick(await students()); if (!s) return; return patch(`/api/students/${s.id}`, r() < 0.5 ? { statusSince: '2025-12-01' } : { statusReason: 'Alasan baru' }) }],
      [10, 'mulai-magang', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        return post('/api/students/bulk-placement', { target: { ids }, ojtPartnerId: partner.id, supervisorId: pick([dosen1, dosen2])!.id, startTraining: true }) }],
      [3, 'clear-placement', async () => { const s = pick(await students()); if (!s) return; return patch(`/api/students/${s.id}`, r() < 0.5 ? { ojtPartnerId: null } : { supervisorId: null }) }],
      [10, 'payment', async () => { const s = pick(await students()); if (!s) return
        return patch(`/api/students/${s.id}`, pick([{ totalFee: 1000, paidAmount: 1000 }, { totalFee: 1000, paidAmount: 250 }, { totalFee: null }, { totalFee: 0 }])!) }],
      [14, 'upload', async () => { const s = pick(await students()); if (!s) return
        const body = new FormData(); body.set('studentProfileId', s.id); body.set('file', new File([PDF], 'laporan.pdf'))
        return app.request('/api/graduation-candidates', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body }) }],
      [3, 'cancel-lulus', async () => { const s = pick(await students()); if (!s) return; return post('/api/graduation-candidates/cancel-lulus', { studentProfileId: s.id }) }],
      [5, 'open-round', async () => post('/api/graduation-rounds', { name: `G${seed}-${++n}`, paymentDeadline: r() < 0.6 ? '2099-03-31' : '2020-03-31', paymentInstructions: 'Transfer', ceremonyAt: pick([null, PAST, FUTURE]), location: null })],
      [2, 'move-deadline', async () => { const o = await openRound(); if (!o) return; return patch(`/api/graduation-rounds/${o.id}`, { paymentDeadline: r() < 0.5 ? '2099-06-30' : '2020-06-30' }) }],
      [2, 'set-ceremony', async () => { const o = await openRound(); if (!o) return; return patch(`/api/graduation-rounds/${o.id}`, { ceremonyAt: pick([null, PAST, FUTURE]) }) }],
      [16, 'wisuda-action', async () => { const ids = some(await cands()).map((c) => c.id); if (!ids.length) return
        const action = pick(['tandai_bayar', 'tandai_bayar', 'tandai_belum_bayar', 'tetapkan_wisuda', 'tetapkan_wisuda', 'batalkan_wisuda', 'tidak_ikut', 'batalkan_tidak_ikut'])!
        return post('/api/graduation-candidates/actions', { action, ids, ...(action === 'tidak_ikut' ? { reason: 'Kerja' } : {}) }) }],
      [3, 'keluarkan', async () => { const c = pick(await cands()); if (!c) return; return post(`/api/graduation-candidates/${c.id}/remove`, { reason: 'Salah' }) }],
      [3, 'batal-keluar-wisuda', async () => { const s = pick(await students()); if (!s) return; return post('/api/graduation-candidates/cancel-removal', { studentProfileId: s.id }) }],
      // What staff do at the end of a round: settle everyone still Bisa wisuda, then close
      [4, 'settle-and-close', async () => { const o = await openRound(); if (!o) return
        const calon = async () => (await cands()).filter((c) => c.round_id === o.id && c.status === 'calon').map((c) => c.id)
        let ids = await calon()
        if (ids.length) { await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids }); await post('/api/graduation-candidates/actions', { action: 'tetapkan_wisuda', ids }) }
        ids = await calon()
        if (ids.length) await post('/api/graduation-candidates/actions', { action: 'tidak_ikut', ids, reason: 'Belum lunas' })
        // A round closes only after its ceremony, so most of the time the date is in the past by now
        if (r() < 0.8) await patch(`/api/graduation-rounds/${o.id}`, { ceremonyAt: PAST })
        return post(`/api/graduation-rounds/${o.id}/close`) }],
      [6, 'close-round', async () => { const o = await openRound(); if (!o) return; return post(`/api/graduation-rounds/${o.id}/close`) }],
      [5, 'alumni', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        const st = pick(['alumni', 'landbase', 'on_board', null])
        return post('/api/students/alumni-status', { target: { ids }, alumniStatus: st, workplace: st === 'landbase' || st === 'on_board' ? 'Hotel X' : null, since: st ? '2027-01-05' : null }) }],
      [5, 'lanjut-program', async () => { const s = pick((await students()).filter((x) => r() < 0.3 || x.status === 'lulus')); if (!s) return
        return post(`/api/students/${s.id}/continue`, { level: pick(['d1', 'd2', 'd3']), jurusanId: pick([fbs, hk]), intakeYear: 2027 }) }],
      // Between semesters staff switch the old one off before the next is active; kelas moves and Buat kelas kuliah wait
      [3, 'semester-off-on', async () => { const [t] = await q(sql`select is_active from terms where id = ${termNow.id}`)
        return post(`/api/terms/${termNow.id}/${t.is_active ? 'deactivate' : 'activate'}`) }],
      [3, 'program-edit', async () => { const s = pick(await students()); if (!s) return
        return patch(`/api/students/${s.id}`, r() < 0.5 ? { level: pick([...LEVELS]) } : { jurusanId: pick([fbs, hk]) }) }],
      // A few rows through the Excel import, with the kelas, mitra and dosen of this seed by name
      [3, 'import', async () => {
        const rows = Array.from({ length: 1 + int(3) }, () => { const level = pick([...LEVELS])!; const code = pick(['FBS', 'HK'])!; const st = pick(['In house', 'In house', 'Training', 'Cuti', 'Keluar'])!; const i = ++n
          const byHeader: Record<string, string | number> = { NIM: `W${seed}I${i}`, Nama: `W${seed}-${i}`, Gender: pick(['Laki-laki', 'Perempuan'])!, 'Tahun masuk': 2026, Program: level.toUpperCase(), Jurusan: code,
            'Status perkuliahan': st, Alasan: st === 'Cuti' || st === 'Keluar' ? reason() : '', 'Total bayar': r() < 0.6 ? 1000 : '', 'Sudah dibayar': r() < 0.4 ? 1000 : '',
            Kelas: r() < 0.4 ? `${seed.toString(36).toUpperCase().padStart(2, '0')}${pick(['A', 'B'])}` : '', 'Tempat OJT': r() < 0.5 || st === 'Training' ? `Hotel ${seed}` : '', 'Dosen pembimbing': st === 'Training' || r() < 0.3 ? pick([`Dosen ${seed}`, `Dosen ${seed} B`])! : '' }
          return STUDENT_COLUMNS.map((c) => byHeader[c.header] ?? '') })
        return upload(app, '/api/students/import', { cookie, file: await sheetFile([STUDENT_COLUMNS.map((c) => c.header), ...rows]) }) }],
      [4, 'bulk-status', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return; const st = pick(['in_house', 'training', 'cuti', 'keluar'])!
        return post('/api/students/bulk-status', { target: { ids }, status: st, ...(r() < 0.8 ? { reason: 'Alasan massal' } : {}) }) }],
    ]
    const total = actions.reduce((a, [w]) => a + w, 0)

    for (let step = 1; step <= STEPS; step++) {
      let roll = r() * total
      const [, name, run] = actions.find(([w]) => (roll -= w) < 0)!
      const res = await run()
      if (!res) continue
      const where = `seed ${seed} step ${step} ${name} -> ${res.status}`
      tally.set(`${name} ${res.status}`, (tally.get(`${name} ${res.status}`) ?? 0) + 1)
      if (res.status >= 500 && res.status !== 503) throw new Error(`${where}: ${await res.text()}`)
      for (const [rule, broken] of Object.entries(RULES)) {
        const rows = await broken()
        if (rows.length) throw new Error(`${where} broke the rule: ${rule}\n${JSON.stringify(rows.slice(0, 3))}`)
      }
    }
    for (const s of await q(sql`select p.study_status || coalesce('/' || c.status::text, '') || coalesce('/' || p.alumni_status::text, '') as k from student_profiles p left join graduation_candidates c on c.student_profile_id = p.id`)) reached.add(s.k)
    if ((await q(sql`select 1 from student_profiles group by user_id having count(*) > 1`)).length) reached.add('two-programs-one-person')
    if ((await q(sql`select 1 from graduation_rounds where closed_at is not null`)).length) reached.add('closed-round')
    if ((await q(sql`select 1 from enrollments limit 1`)).length) reached.add('in-classes')
    if ((await q(sql`select 1 from audit_logs where after ? 'classesJoined' limit 1`)).length) reached.add('moved-kelas-with-classes')
    if ((await q(sql`select 1 from audit_logs where action = 'term.deactivated' limit 1`)).length) reached.add('semester-switched-off')
    if ((await q(sql`select 1 from audit_logs where action = 'student.imported' limit 1`)).length) reached.add('imported')
  }
  if (process.env.WALK_SEEDS) console.log('responses:', [...tally].sort().map(([k, v]) => `${k}=${v}`).join('  '), '\nstates reached:', [...reached].sort().join('  '))
  expect(tally.size).toBeGreaterThan(20)
}, 1_800_000)
