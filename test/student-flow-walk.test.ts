// Random sequences of staff actions on the mahasiswa flow, with the rules checked in the database after every step.
// Seeded, so a failure names the seed and step that reproduce it. The suite runs a short walk; before a release run a
// long one: WALK_SEEDS=24 WALK_STEPS=1000 pnpm vitest run test/student-flow-walk.test.ts
import { expect, test } from 'vitest'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { call, cookieFor, createUser, jurusanId, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeTerm, ownerDb, sheetFile, upload } from './helpers.ts'
import { STUDENT_COLUMNS } from '../src/modules/students/service.ts'
import { syncKasir } from '../src/modules/kasir/service.ts'
import { checkData } from '../src/db/invariants.ts'
import { fakeKasir } from './fake-kasir.ts'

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

// The rules themselves are in src/db/invariants.ts, shared with the nightly check on production

test(`random walks keep every rule (${SEEDS} seeds x ${STEPS} steps)`, async () => {
  const tally = new Map<string, number>()
  const reached = new Set<string>()
  const fbs = await jurusanId('FBS')
  const hk = await jurusanId('HK')
  const LEVELS = ['d1', 'd2', 'd3'] as const
  // Every program has a paket for semester 1
  const courseIds = [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id]
  for (const jurusan of ['FBS', 'HK']) for (const level of LEVELS) await makePackage({ jurusan, level, semester: 1, courseIds })
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const PAST = '2020-06-01T02:00:00.000Z'
  const FUTURE = '2099-06-12T01:00:00.000Z'
  // The figures come from kasir. One account no student has keeps kasir's list from ever being empty, which the client treats as a failure.
  fakeKasir.configured = true
  fakeKasir.accounts = [{ nim: 'KASIR-LAIN', name: 'Bukan mahasiswa', totalFee: 1000, paidAmount: 0 }]
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed)
    // Each seed: one semester under way, one already over and one made ahead, later than the seed before's (a walk may
    // Tutup and Mulai semester, so the seeds don't share them); the one before is closed past the API
    await ownerDb.execute(sql`update terms set is_active = false, closed_at = coalesce(closed_at, now()) where is_active`)
    const termPast = await makeTerm({ academicYear: 2024 + 2 * seed, kind: 'genap', closed: true })
    const termNow = await makeTerm({ academicYear: 2025 + 2 * seed, kind: 'ganjil', isActive: true })
    const termNext = await makeTerm({ academicYear: 2025 + 2 * seed, kind: 'genap' })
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
    // A second Tempat magang, so Pindah tempat (and Urungkan pindah) can happen
    const partner2 = await makePartner(`Hotel ${seed} B`)
    const post = (path: string, json?: unknown) => call(app, 'POST', path, { cookie, json })
    const patch = (path: string, json: unknown) => call(app, 'PATCH', path, { cookie, json })
    let n = 0
    const students = () => q(sql`select p.id, s.nim, cp.status, p.level, p.jurusan_id, p.previous_profile_id, p.intake_year, s.total_fee from student_profiles p join current_periods cp on cp.student_profile_id = p.id join students s on s.id = p.student_id join users u on u.id = s.user_id where u.name like ${`W${seed}-%`}`)
    const cands = () => q(sql`select w.record_id as id, w.word, w.student_profile_id, w.round_id from wisuda_status w join student_profiles p on p.id = w.student_profile_id join students s on s.id = p.student_id join users u on u.id = s.user_id where u.name like ${`W${seed}-%`}`)
    // Entries whose latest magang has its laporan akhir in
    const withLaporan = async () => new Set((await q(sql`select lm.student_profile_id as id from latest_magang lm join magang m on m.id = lm.magang_id where m.laporan_drive_id is not null`)).map((x) => x.id as string))
    // The audit rows the latest wisuda action returned, for its Urungkan
    let lastUndo: string[] = []
    const openRound = async () => (await q(sql`select id from graduation_rounds where closed_at is null`))[0]
    // Catat kehadiran dan tutup from the attendance sheet: most of those who can attend are marked Hadir, now and then
    // one who can't (refused)
    const closeRound = async (id: string) => {
      const sheet = await call(app, 'GET', `/api/graduation-rounds/${id}/attendance`, { cookie })
      const rows = sheet.status === 200 ? ((await sheet.json()) as { rows: { id: string; canAttend: boolean }[] }).rows : []
      const hadir = rows.filter((x) => (x.canAttend ? r() < 0.8 : r() < 0.02)).map((x) => x.id)
      return post(`/api/graduation-rounds/${id}/close`, { hadir })
    }
    const reason = () => (r() < 0.9 ? 'Alasan uji' : '')
    // The required fields, one of them dropped one time in ten
    const without = (required: Record<string, unknown>) => { if (r() >= 0.1) return required; const { [pick(Object.keys(required))!]: _gone, ...rest } = required; return rest }

    const actions: [number, string, () => Promise<Response | undefined>][] = [
      // Angkatan and No HP are required: now and then one is left out, and the API refuses the student. Most new students
      // are in kasir already. The form takes no Tempat magang or dosen pembimbing (422), and a Training one is refused
      // (USE_MULAI_MAGANG): Training starts with Mulai magang.
      [10, 'create', async () => { const level = pick([...LEVELS])!; const jur = pick([fbs, hk])!; const nim = `W${seed}X${++n}`
        if (r() < 0.6) fakeKasir.accounts.push({ nim, name: `W${seed}-${n}`, totalFee: 1000, paidAmount: r() < 0.7 ? 1000 : 400 })
        return post('/api/students', {
        nim, name: `W${seed}-${n}`, gender: r() < 0.5 ? 'l' : 'p', intakeYear: 2026, level, jurusanId: jur,
        ...(r() < 0.4 ? { cohortId: pick(kelasOf(jur, level))!.id } : {}), ...without({ angkatan: 26, phone: '081234567890' }),
        ...(r() < 0.15 ? { status: pick(['training', 'cuti', 'keluar']), statusReason: reason() || undefined, ...(r() < 0.5 ? { ojtPartnerId: partner.id, supervisorId: pick([dosen1, dosen2])!.id } : {}) } : {}),
      }) }],
      // Mostly a kelas of the student's own program; now and then no kelas, or one that does not fit
      [7, 'kelas-move', async () => { const s = pick(await students()); if (!s) return
        const to = r() < 0.15 ? null : r() < 0.1 ? pick(kelas)!.id : pick(kelasOf(s.jurusan_id, s.level))!.id
        return patch(`/api/students/${s.id}`, { cohortId: to }) }],
      [5, 'buat-kelas-kuliah', async () => post('/api/class-offerings/generate', {
        termId: pick([termNow, termNow, termNext, termPast])!.id,
        cohorts: [...new Set([pick(kelas)!.id, pick(kelas)!.id, pick(kelas)!.id])].map((cohortId) => ({ cohortId, semester: 1 })) })],
      // Staff add a student to a class by hand, now and then one of another kelas (a retake); the class rule allows that
      [4, 'hand-add', async () => { const s = pick(await students()); const k = pick(kelas); if (!s || !k) return
        const o = pick(await q(sql`select id from class_offerings where cohort_id = ${k.id}`)); if (!o) return
        return post(`/api/class-offerings/${o.id}/enrollments`, { studentProfileId: s.id }) }],
      [3, 'dosen-off-on', async () => call(app, 'PATCH', `/api/users/${dosen2.id}`, { cookie: admin, json: { isActive: r() < 0.5 } })],
      [8, 'status', async () => { const s = pick(await students()); if (!s) return; const st = pick(['in_house', 'training', 'cuti', 'keluar'])!
        // Training is refused (Mulai magang starts it), as is In house from Training (Kembali dari tempat magang); Cuti and Keluar end a magang
        return patch(`/api/students/${s.id}`, { status: st, ...(r() < 0.8 ? { statusReason: reason() || undefined } : {}), ...(r() < 0.3 ? { statusSince: '2026-01-15' } : {}) }) }],
      [3, 'date-or-reason-only', async () => { const s = pick(await students()); if (!s) return; return patch(`/api/students/${s.id}`, r() < 0.5 ? { statusSince: '2025-12-01' } : { statusReason: 'Alasan baru' }) }],
      // Now and then from an earlier day, so a Cuti dated 2026-01-15 would end the magang before it began
      [10, 'mulai-magang', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        return post('/api/magang/start', { target: { ids }, ojtPartnerId: partner.id, supervisorId: pick([dosen1, dosen2])!.id, ...(r() < 0.3 ? { since: '2026-02-01' } : {}) }) }],
      // Now and then a day before Mulai, which is skipped and named; a Training student comes back In house otherwise
      [6, 'kembali-magang', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        return post('/api/magang/return', { target: { ids }, ...(r() < 0.3 ? { on: '2026-01-10' } : {}) }) }],
      // Now and then a day on or before the current place's start, or the place the student is at already
      [6, 'move-magang', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        return post('/api/magang/move', { target: { ids }, ojtPartnerId: pick([partner, partner2])!.id, ...(r() < 0.5 ? { on: pick(['2026-01-10', '2026-02-01', '2026-03-01'])! } : {}) }) }],
      // Urungkan the last magang step: mostly the one the student page offers, now and then a stale one, with other students
      // mixed in; now and then with a replacement dosen for a magang that reopens under one switched off
      [6, 'undo-magang', async () => { const s = pick(await students()); if (!s) return
        const offered = ((await (await call(app, 'GET', `/api/students/${s.id}/history`, { cookie })).json()) as { magangUndo: string | null }).magangUndo
        const step = offered && r() < 0.8 ? offered : pick(['mulai', 'pindah', 'kembali', 'berhenti'])!
        return post('/api/magang/undo', { ids: [...new Set([s.id, ...some(await students()).map((o) => o.id)])], step, ...(r() < 0.3 ? { supervisorId: pick([dosen1, dosen2])!.id } : {}) }) }],
      // The step a student's page offers for a magang that ended under a dosen who is switched off since: Urungkan needs a
      // replacement dosen, which is given most of the time (the other times the student is skipped and named)
      [3, 'undo-under-off-dosen', async () => {
        const stuck = await q(sql`select p.id from student_profiles p join students s on s.id = p.student_id join users u on u.id = s.user_id
          join magang m on m.student_profile_id = p.id and m.ended_as is not null join users d on d.id = m.supervisor_id
          where u.name like ${`W${seed}-%`} and not d.is_active`)
        const s = pick(stuck); if (!s) return
        const offered = ((await (await call(app, 'GET', `/api/students/${s.id}/history`, { cookie })).json()) as { magangUndo: string | null }).magangUndo
        if (!offered) return
        return post('/api/magang/undo', { ids: [s.id], step: offered, ...(r() < 0.8 ? { supervisorId: dosen1.id } : {}) }) }],
      // Perbaiki one place (its Tempat magang or its day) or one magang (its end or dosen pembimbing); dates now and then out of order
      [5, 'fix-magang', async () => {
        const place = pick(await q(sql`select pl.id, pl.magang_id from magang_places pl join magang m on m.id = pl.magang_id join student_profiles p on p.id = m.student_profile_id
          join students s on s.id = p.student_id join users u on u.id = s.user_id where u.name like ${`W${seed}-%`}`)); if (!place) return
        const day = pick(['2026-01-10', '2026-02-01', '2026-03-01', '2026-03-02'])!
        return r() < 0.5
          ? patch(`/api/magang/places/${place.id}`, pick([{ partnerId: pick([partner, partner2])!.id }, { startedOn: day }])!)
          : patch(`/api/magang/${place.magang_id}`, pick([{ endedOn: day }, { supervisorId: pick([dosen1, dosen2])!.id }])!) }],
      // Staff take a student out of a class by hand, cancel or restore a class, or set its dosen (a dosen teaching can't be switched off)
      [3, 'hand-remove', async () => { const e = pick(await q(sql`select id, offering_id from enrollments where left_reason is null or left_reason = 'status'`)); if (!e) return
        return call(app, 'DELETE', `/api/class-offerings/${e.offering_id}/enrollments/${e.id}`, { cookie }) }],
      [2, 'cancel-restore', async () => { const o = pick(await q(sql`select id, cancelled_at from class_offerings`)); if (!o) return
        return post(`/api/class-offerings/${o.id}/${o.cancelled_at ? 'restore' : 'cancel'}`) }],
      [3, 'set-lecturers', async () => { const o = pick(await q(sql`select id from class_offerings`)); if (!o) return
        return call(app, 'PUT', `/api/class-offerings/${o.id}/lecturers`, { cookie, json: { userIds: pick([[], [dosen1.id], [dosen2.id], [dosen1.id, dosen2.id]])!.map(String) } }) }],
      [4, 'change-supervisor', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        return post('/api/magang/supervisor', { target: { ids }, supervisorId: pick([dosen1, dosen2])!.id }) }],
      // Kasir changes a student's figures, lunas half the time (paid up or overpaid; else part paid, no total yet, or the NIM
      // gone), and the sync copies them
      [10, 'kasir', async () => { const s = pick(await students()); if (!s) return
        const figures = pick([{ totalFee: 1000, paidAmount: 1000 }, { totalFee: 1000, paidAmount: 1000 }, { totalFee: 1000, paidAmount: 250 }, { totalFee: 1000, paidAmount: 1500 }, { totalFee: 0, paidAmount: 300 }, null])
        fakeKasir.accounts = [...fakeKasir.accounts.filter((a) => a.nim !== s.nim), ...(figures ? [{ nim: s.nim, name: 'Kasir', ...figures }] : [])]
        return new Response(null, { status: (await syncKasir()) ? 200 : 503 }) }],
      // Now and then with a Tanggal kembali, which a Training student's current place may have begun after
      [14, 'upload', async () => { const s = pick(await students()); if (!s) return
        const body = new FormData(); body.set('studentProfileId', s.id); body.set('file', new File([PDF], 'laporan.pdf'))
        if (r() < 0.3) body.set('returnedOn', pick(['2026-02-01', '2026-03-01'])!)
        return app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: cookie }, body }) }],
      // Simpan nilai: mostly both passed with a penguji, now and then a failing one (0 fails, anything above passes) or one emptied
      [10, 'nilai', async () => { const all = await students(); const laporan = await withLaporan(); const s = pick(r() < 0.85 ? all.filter((x) => x.status === 'in_house' && laporan.has(x.id)) : all); if (!s) return
        const score = () => (r() < 0.85 ? 80 : r() < 0.5 ? 0 : null)
        return call(app, 'PATCH', '/api/magang/nilai', { cookie, json: { studentProfileId: s.id, magangScore: score(), examinerId: pick([dosen1, dosen2])!.id, tugasAkhirScore: score() } }) }],
      // Isi nilai semua mata kuliah (spec 2026-11-29): every class a student holds, mostly one whose laporan is in, each
      // class's components all 80 or now and then all 0 (a final of 0 fails); a semester not started yet is refused
      [8, 'nilai-mata-kuliah', async () => { const all = await students()
        const laporan = await withLaporan()
        const s = pick(r() < 0.8 ? all.filter((x) => laporan.has(x.id)) : all); if (!s) return
        let res: Response | undefined
        for (const e of await q(sql`select id, offering_id from enrollments where student_profile_id = ${s.id} and (left_reason is null or left_reason = 'status')`)) {
          const v = r() < 0.85 ? 80 : 0
          res = await call(app, 'PUT', `/api/class-offerings/${e.offering_id}/nilai`, { cookie, json: { rows: [{ enrollmentId: e.id, scores: { kehadiran: v, tugas: v, sikap: v, praktik: v, ujian: v } }] } })
          if (res.status !== 200) break
        }
        return res }],
      // Tutup semester of the running one, then Mulai semester of the next (refused while the running one is open)
      [2, 'tutup-semester', async () => { const [t] = await q(sql`select id from terms where is_active`); if (!t) return; return post(`/api/terms/${t.id}/close`) }],
      [1, 'mulai-semester', async () => post(`/api/terms/${termNext.id}/activate`)],
      // Mostly students whose laporan is in, as on the Laporan diterima list
      [5, 'luluskan', async () => { const all = await students(); const laporan = await withLaporan(); const ids = some(r() < 0.8 ? all.filter((x) => laporan.has(x.id)) : all).map((s) => s.id); if (!ids.length) return
        return post('/api/magang/luluskan', { target: { ids } }) }],
      // Mostly a Lulus or In house student, so every way back (Training with the magang reopened, In house, Menunggu lunas) is
      // reached; now and then with a replacement dosen for a magang that reopens under one switched off
      [3, 'urungkan-laporan', async () => { const all = await students(); const s = pick(r() < 0.8 ? all.filter((x) => x.status === 'lulus' || x.status === 'in_house') : all); if (!s) return
        return post('/api/magang/laporan/undo', { studentProfileId: s.id, ...(r() < 0.3 ? { supervisorId: pick([dosen1, dosen2])!.id } : {}) }) }],
      [3, 'urungkan-lulus', async () => { const all = await students(); const s = pick(r() < 0.8 ? all.filter((x) => x.status === 'lulus') : all); if (!s) return
        return post('/api/magang/lulus/undo', { ids: [s.id] }) }],
      [5, 'open-round', async () => post('/api/graduation-rounds', { name: `G${seed}-${++n}`, registrationClosesOn: r() < 0.6 ? '2099-03-31' : '2020-03-31', paymentInstructions: 'Transfer', ceremonyAt: pick([null, PAST, FUTURE]), location: null })],
      [2, 'move-deadline', async () => { const o = await openRound(); if (!o) return; return patch(`/api/graduation-rounds/${o.id}`, { registrationClosesOn: r() < 0.5 ? '2099-06-30' : '2020-06-30' }) }],
      [2, 'set-ceremony', async () => { const o = await openRound(); if (!o) return; return patch(`/api/graduation-rounds/${o.id}`, { ceremonyAt: pick([null, PAST, FUTURE]) }) }],
      [22, 'wisuda-action', async () => { const ids = some(await cands()).map((c) => c.id); if (!ids.length) return
        const action = pick(['tandai_bayar', 'tandai_bayar', 'tandai_bayar', 'hapus_tanda_bayar', 'tidak_ikut', 'ikutkan_gelombang', 'batal', 'ikutkan_wisuda'])!
        const res = await post('/api/graduation-candidates/actions', { action, ids, ...(action === 'tidak_ikut' || action === 'batal' ? { reason: 'Kerja' } : {}) })
        const undo = res.status === 200 ? ((await res.clone().json()) as { undo: string[] }).undo : []
        if (undo.length) lastUndo = undo
        return res }],
      // Urungkan of the latest wisuda action, now and then after something else changed the students
      [4, 'urungkan-wisuda', async () => { if (!lastUndo.length) return; const auditIds = lastUndo; lastUndo = []; return post('/api/graduation-candidates/undo', { auditIds }) }],
      // What staff do at the end of a round: tick those still Belum bayar, then, once the ceremony has passed, record who came
      [4, 'settle-and-close', async () => { const o = await openRound(); if (!o) return
        // Everyone in it, an earlier seed's students too: the seeds share the database, and an open gelombang outlives its seed
        const ids = (await q(sql`select record_id from wisuda_status where round_id = ${o.id} and word = 'belum_bayar'`)).map((c) => c.record_id as string)
        if (ids.length) await post('/api/graduation-candidates/actions', { action: 'tandai_bayar', ids })
        // A round closes only after its ceremony, which is on or after Pendaftaran tutup: most of the time both have gone by
        if (r() < 0.8) await patch(`/api/graduation-rounds/${o.id}`, { registrationClosesOn: '2020-03-31', ceremonyAt: PAST })
        return closeRound(o.id) }],
      [6, 'close-round', async () => { const o = await openRound(); if (!o) return; return closeRound(o.id) }],
      // Koreksi kehadiran on a student of a closed gelombang, mostly the latest (an earlier one is refused): mostly a flip of
      // Hadir or Tidak hadir, now and then anything
      [4, 'koreksi', async () => {
        const entries = await q(sql`select e.round_id, w.record_id, e.outcome, g.closed_at = (select max(closed_at) from graduation_rounds) as latest
          from wisuda_entries e join graduation_rounds g on g.id = e.round_id and g.closed_at is not null join wisuda_status w on w.student_profile_id = e.student_profile_id`)
        const e = pick(r() < 0.8 ? entries.filter((x) => x.latest) : entries); if (!e) return
        const hadir = r() < 0.8 ? e.outcome !== 'hadir' : r() < 0.5
        return post(`/api/graduation-rounds/${e.round_id}/attendance-fix`, { id: e.record_id, hadir, reason: 'Koreksi' }) }],
      // Koreksi kehadiran from Hadir to Tidak hadir while a gelombang is open: the student joins it when its Pendaftaran tutup
      // takes their laporan day, and waits otherwise
      [3, 'koreksi-while-open', async () => { if (!(await openRound())) return
        const e = pick(await q(sql`select e.round_id, w.record_id from wisuda_entries e join graduation_rounds g on g.id = e.round_id and g.closed_at is not null
          join wisuda_status w on w.student_profile_id = e.student_profile_id where e.outcome = 'hadir' and g.closed_at = (select max(closed_at) from graduation_rounds)`)); if (!e) return
        return post(`/api/graduation-rounds/${e.round_id}/attendance-fix`, { id: e.record_id, hadir: false, reason: 'Koreksi' }) }],
      // Hapus gelombang: refused once the ceremony has passed
      [2, 'hapus-gelombang', async () => { const o = await openRound(); if (!o) return; return call(app, 'DELETE', `/api/graduation-rounds/${o.id}`, { cookie }) }],
      [5, 'alumni', async () => { const ids = some(await students()).map((s) => s.id); if (!ids.length) return
        const st = pick(['alumni', 'landbase', 'on_board', null])
        return post('/api/students/alumni-status', { target: { ids }, alumniStatus: st, workplace: st === 'landbase' || st === 'on_board' ? 'Hotel X' : null, since: st ? '2026-01-05' : null }) }],
      // Mostly a higher program in the same jurusan, now and then with its kelas; now and then any program
      [5, 'lanjut-program', async () => { const s = pick(await students()); if (!s) return
        const higher = LEVELS.filter((l) => LEVELS.indexOf(l) > LEVELS.indexOf(s.level))
        const sensible = higher.length > 0 && r() < 0.8
        const level = sensible ? pick(higher)! : pick([...LEVELS])!
        const jur = sensible ? s.jurusan_id : pick([fbs, hk])!
        return post(`/api/students/${s.id}/continue`, { level, jurusanId: jur, intakeYear: 2026,
          ...(r() < 0.4 ? { cohortId: pick(kelasOf(jur, level))!.id } : {}), ...without({ angkatan: 27 }) }) }],
      // Urungkan lanjut program: mostly on an In house entry that came through Lanjut program, now and then on any entry
      [4, 'cancel-continue', async () => { const all = await students(); const continued = all.filter((s) => s.previous_profile_id && (s.status === 'in_house' || r() < 0.2))
        const s = pick(continued.length && r() < 0.85 ? continued : all); if (!s) return
        return post(`/api/students/${s.id}/cancel-continue`) }],
      // Tahun masuk corrected on any entry, often one a later program grew from (Naik program or Lulus); an entry off
      // 2026, the year of every kelas here, mostly goes back to it
      [4, 'intake-year', async () => { const all = await students(); const grownFrom = all.filter((s) => all.some((o) => o.previous_profile_id === s.id))
        const s = pick(grownFrom.length && r() < 0.6 ? grownFrom : all); if (!s) return
        return patch(`/api/students/${s.id}`, { intakeYear: s.intake_year !== 2026 && r() < 0.7 ? 2026 : pick([2025, 2027])! }) }],
      // Between semesters staff switch the old one off before the next is active; kelas moves and Buat kelas kuliah wait
      [3, 'semester-off-on', async () => { const [t] = await q(sql`select is_active from terms where id = ${termNow.id}`)
        return post(`/api/terms/${termNow.id}/${t.is_active ? 'deactivate' : 'activate'}`) }],
      [3, 'program-edit', async () => { const s = pick(await students()); if (!s) return
        return patch(`/api/students/${s.id}`, r() < 0.5 ? { level: pick([...LEVELS]) } : { jurusanId: pick([fbs, hk]) }) }],
      // A few rows through the Excel import, with the kelas, mitra and dosen of this seed by name
      [3, 'import', async () => {
        const rows = Array.from({ length: 1 + int(3) }, () => { const level = pick([...LEVELS])!; const code = pick(['FBS', 'HK'])!; const st = pick(['In house', 'In house', 'Training', 'Cuti', 'Keluar'])!; const i = ++n
          // Mostly a Tempat magang and dosen together (a Training student needs both); an In house one with both is back from it
          // (Kembali dari tempat magang, which its Sejak then follows), the rest now and then with one of them or the day alone
          const placed = st === 'Training' || r() < 0.4
          const byHeader: Record<string, string | number> = { NIM: `W${seed}I${i}`, Nama: `W${seed}-${i}`, Gender: pick(['Laki-laki', 'Perempuan'])!, 'Tahun masuk': 2026, Program: level.toUpperCase(), Jurusan: code,
            'Status perkuliahan': st, Alasan: st === 'Cuti' || st === 'Keluar' ? reason() : '',
            Kelas: r() < 0.4 ? `${seed.toString(36).toUpperCase().padStart(2, '0')}${pick(['A', 'B'])}` : '', Angkatan: r() < 0.95 ? 26 : '', 'No HP': r() < 0.95 ? '081234567890' : '', 'Tempat magang': placed || r() < 0.08 ? `Hotel ${seed}` : '', 'Dosen pembimbing': placed || r() < 0.08 ? pick([`Dosen ${seed}`, `Dosen ${seed} B`])! : '',
            'Mulai magang': placed && r() < 0.6 ? '2026-02-01' : '',
            'Kembali dari tempat magang': (st === 'In house' && placed && r() < 0.8) || r() < 0.04 ? pick(['2026-03-01', '2026-10-20'])! : '' }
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
      for (const r of await checkData(ownerDb)) {
        if (r.status === 'broken') throw new Error(`${where} broke the rule: ${r.name}\n${JSON.stringify(r.sample)}`)
      }
    }
    for (const s of await q(sql`select cp.status || coalesce('/' || w.word, '') || coalesce('/' || p.alumni_status::text, '') as k from student_profiles p join current_periods cp on cp.student_profile_id = p.id left join wisuda_status w on w.student_profile_id = p.id`)) reached.add(s.k)
    if ((await q(sql`select 1 from student_profiles group by student_id having count(*) > 1`)).length) reached.add('two-programs-one-person')
    if ((await q(sql`select 1 from graduation_rounds where closed_at is not null`)).length) reached.add('closed-round')
    // A failed nilai magang, then Mulai magang again (the owner, 2026-11-28)
    if ((await q(sql`select 1 from magang a join magang b on b.student_profile_id = a.student_profile_id and b.created_at > a.created_at where a.ended_as = 'kembali' and a.magang_score <= 0 limit 1`)).length) reached.add('magang-repeated')
    // Koreksi kehadiran's two ways out of the open gelombang question: joined it (to Tidak hadir) or left it (to Hadir)
    for (const x of await q(sql`select distinct case when after ? 'joinedRoundId' then 'koreksi-joined' when after ? 'leftRoundId' then 'koreksi-left' else 'koreksi-' || (after->>'outcome') end as k
      from audit_logs where action = 'graduation.attendance_fixed'`)) reached.add(x.k)
    if ((await q(sql`select 1 from enrollments limit 1`)).length) reached.add('in-classes')
    if ((await q(sql`select 1 from audit_logs where after ? 'classesJoined' limit 1`)).length) reached.add('moved-kelas-with-classes')
    if ((await q(sql`select 1 from audit_logs where action = 'term.deactivated' limit 1`)).length) reached.add('semester-switched-off')
    if ((await q(sql`select 1 from audit_logs where action = 'term.activated' and entity_id = ${termNext.id}::text limit 1`)).length) reached.add('next-semester-started')
    // Lulus through Luluskan on mata kuliah nilai (spec 2026-11-29 D9)
    if ((await q(sql`select 1 from enrollments e join current_periods cp on cp.student_profile_id = e.student_profile_id join wisuda_records w on w.student_profile_id = e.student_profile_id
      where cp.status = 'lulus' and w.lulus_via = 'luluskan' and e.scored_at is not null limit 1`)).length) reached.add('lulus-with-course-nilai')
    if ((await q(sql`select 1 from audit_logs where action = 'student.imported' limit 1`)).length) reached.add('imported')
    // An imported row that came back from its magang: In house with a Kembali from its first period
    if ((await q(sql`select 1 from magang m join student_profiles p on p.id = m.student_profile_id where m.from_import and m.ended_as = 'kembali' limit 1`)).length) reached.add('imported-back-from-magang')
    if ((await q(sql`select 1 from audit_logs where action = 'student.continue_cancelled' limit 1`)).length) reached.add('continue-cancelled')
    for (const x of await q(sql`select distinct coalesce('undone-' || (after->>'step'), 'magang-fixed') as k from audit_logs where action in ('magang.undone', 'magang.fixed')`)) reached.add(x.k)
    if ((await q(sql`select 1 from audit_logs where action = 'magang.undone' and after ? 'supervisorId' limit 1`)).length) reached.add('undone-under-replacement-dosen')
    if ((await q(sql`select 1 from audit_logs where action = 'class_offering.cancelled' limit 1`)).length) reached.add('class-cancelled')
    // A class row left by a status change that came back with the student
    if ((await q(sql`select 1 from enrollments e join audit_logs a on a.entity_id = e.student_profile_id::text where e.left_at is null and a.action = 'student.updated' and a.after->>'status' = 'in_house' limit 1`)).length) reached.add('back-in-class')
    // Tahun masuk changed on an entry after a later program grew from it
    if ((await q(sql`select 1 from audit_logs u join audit_logs c on c.action = 'student.continued' and c.before->>'profileId' = u.entity_id and c.id < u.id
      where u.action = 'student.updated' and u.after ? 'intakeYear' limit 1`)).length) reached.add('intake-year-after-lanjut')
  }
  if (process.env.WALK_SEEDS) console.log('responses:', [...tally].sort().map(([k, v]) => `${k}=${v}`).join('  '), '\nstates reached:', [...reached].sort().join('  '))
  expect(tally.size).toBeGreaterThan(20)
  // A long walk reaches the paths that need a run of steps: Urungkan under a replacement dosen, Koreksi to Tidak hadir while a
  // gelombang is open (the student joins it), a row imported back from the tempat magang
  if (SEEDS * STEPS >= 10_000) for (const k of ['undone-under-replacement-dosen', 'koreksi-joined', 'imported-back-from-magang', 'magang-repeated', 'in-classes', 'next-semester-started']) expect(reached.has(k), `the walk never reached ${k}`).toBe(true)
}, 1_800_000)
