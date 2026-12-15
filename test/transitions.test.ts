// Runs test/transition-table.ts: each row on a fresh database, starting from its situation built the way staff would
// reach it (the API where the flow has a step for it), then one action. A refused action leaves the student exactly as
// they were and writes no audit row; an allowed one ends as the row says and is audited.
import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { checkData } from '../src/db/invariants.ts'
import { witaDate, witaDayStart } from '../src/lib/time.ts'
import { syncKasir } from '../src/modules/kasir/service.ts'
import { examAverageSql, examDoneSql } from '../src/modules/magang/grades.ts'
import { aspects, call, cookieFor, gradeExam, lanjutBody, loginAs, makeCohort, makeCourse, makeDosen, makePackage, makePartner, makeStudent, makeTerm, ownerDb, setStatus, tookCourse, switchOffTerm } from './helpers.ts'
import { fakeKasir } from './fake-kasir.ts'
import { makeRound } from './graduation-helpers.ts'
import { ROWS } from './transition-table.ts'
import type { Action, Row, Snap, State } from './transition-table.ts'
import type { Level } from '../src/types.ts'
import { firstRow } from '../src/lib/rows.ts'
import { defined } from '../src/lib/test-support.ts'


const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const PAST = '2026-01-10T02:00:00.000Z'
const FUTURE = '2099-06-12T01:00:00.000Z'
const q = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))] as Record<string, unknown>[]

type Ctx = { staf: string; profileId: string; userId: string; candidateId?: string; roundId?: string; partnerB: string; dosenOwn: string; dosenOther: string; termId?: string; kelasA?: string; kelasB?: string; newProfileId?: string }

async function ok(res: Response | Promise<Response>, step: string): Promise<Response> {
  const r = await res
  if (r.status >= 300) throw new Error(`setting up "${step}" answered ${r.status}: ${await r.text()}`)
  return r
}

const lanjut = async (staf: string, profileId: string, level: Level = 'd2', jurusan = 'FBS') =>
  call(app, 'POST', `/api/students/${profileId}/continue`, { cookie: staf, json: await lanjutBody({ level, jurusan, intakeYear: 2027 }) })

const uploadTugasAkhir = (staf: string, profileId: string) => {
  const body = new FormData()
  body.set('studentProfileId', profileId)
  body.set('file', new File([PDF], 'tugas-akhir.pdf'))
  return app.request('/api/magang/tugas-akhir', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: staf }, body })
}

const upload = (staf: string, profileId: string, returnedOn?: string) => {
  const body = new FormData()
  body.set('studentProfileId', profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  if (returnedOn) body.set('returnedOn', returnedOn)
  return app.request('/api/magang/laporan', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: staf }, body })
}

async function build(state: State): Promise<Ctx> {
  const staf = await cookieFor(app)
  const partnerA = await makePartner('Hotel A')
  const partnerB = await makePartner('Hotel B')
  const own = await makeDosen({ name: 'Dosen Pembimbing' })
  const other = await makeDosen({ name: 'Dosen Lain' })
  // In house first, then a Mulai the move and finish rows can go before, as staff record it
  const placed = { statusSince: '2026-08-01' }
  const d3 = state.startsWith('d3_')
  const base = { nim: '25FBS1001', jurusan: 'FBS', level: d3 ? 'd3' as const : 'd1' as const, totalFee: 1000 }
  const waitsForLunas = d3 || state.startsWith('menunggu_lunas') || state.startsWith('diluluskan') || state === 'siap_luluskan' || state.startsWith('laporan_')
  const studying = d3 || state.startsWith('returned') || state === 'cuti_from_training' || state === 'keluar_from_training_d2_studying' || state.startsWith('lulus') || state.startsWith('round') || state.startsWith('training') || state === 'kelas_away' || waitsForLunas
  // Kelas A and B of the student's program with a paket, in the active semester
  const kelas = state.startsWith('kelas') || state === 'naik_kelas' ? {
    term: await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true }),
    a: await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'A' }),
    b: await makeCohort({ jurusan: 'FBS', level: 'd1', intakeYear: 2026, label: 'B' }),
  } : undefined
  if (kelas) await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id, (await makeCourse('MK102')).id] })
  // A classmate on magang gives kelas B its program, so Buat kelas kuliah has a kurikulum for it, and sits in no class
  // (a Cuti one doesn't, SPI 2026-11-27)
  if (kelas) await setStatus((await makeStudent({ cohortId: kelas.b.id, nim: '26FBS1999' })).profileId, 'training')
  const s = await makeStudent({
    ...base,
    ...(kelas ? { cohortId: kelas.a.id } : {}),
    ...(studying ? placed : {}),
    ...(state === 'cuti' || state === 'back_from_cuti' ? { status: 'cuti' as const } : state === 'keluar' || state === 'keluar_d2_studying' ? { status: 'keluar' as const } : {}),
    ...(state === 'imported_training' || state === 'imported_training_moved' ? { status: 'training' as const, statusSince: '2026-09-01', ojtPartnerId: partnerA.id, supervisorId: own.id } : {}),
    ...(state === 'training_unpaid' || waitsForLunas ? { outstandingBalance: 500 } : {}),
  })
  const ctx: Ctx = { staf, profileId: s.profileId, userId: s.userId, partnerB: partnerB.id, dosenOwn: await loginAs(app, own), dosenOther: await loginAs(app, other) }
  // Simpan nilai as staff enter it: the three dosen of the ujian laporan magang, every part 80 unless the state says otherwise
  const passBoth = () => ok(gradeExam(app, s.profileId, 'ujian_laporan'), 'nilai ujian laporan magang')
  if (studying) await ok(call(app, 'POST', '/api/magang/start', { cookie: staf, json: { target: { ids: [s.profileId] }, ojtPartnerId: partnerA.id, supervisorId: own.id, since: '2026-09-01' } }), 'mulai magang')
  if (state.startsWith('returned') || state === 'lulus_from_returned') await ok(call(app, 'POST', '/api/magang/return', { cookie: staf, json: { target: { ids: [s.profileId] } } }), 'kembali dari tempat magang')
  if (state === 'returned_dosen_off') await ok(call(app, 'PATCH', `/api/users/${own.id}`, { cookie: await cookieFor(app, 'admin_sistem'), json: { isActive: false } }), 'nonaktifkan dosen')
  if (state === 'returned_naik') ctx.newProfileId = (await (await ok(lanjut(staf, s.profileId), 'lanjut program')).json()).id
  if (state === 'back_from_cuti') await ok(call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'in_house' } }), 'kembali dari cuti')
  if (state === 'cuti_from_training') await ok(call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'cuti', statusReason: 'Alasan awal' } }), 'cuti')
  if (state === 'keluar_from_training_d2_studying') {
    await ok(call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'keluar', statusReason: 'Pindah' } }), 'keluar')
    await makeStudent({ nim: base.nim, jurusan: 'FBS', level: 'd2', userId: s.userId })
  }
  if (state === 'keluar_d2_studying') await makeStudent({ nim: base.nim, jurusan: 'FBS', level: 'd2', userId: s.userId })
  if (state === 'training_moved' || state === 'imported_training_moved') await ok(call(app, 'POST', '/api/magang/move', { cookie: staf, json: { target: { ids: [s.profileId] }, ojtPartnerId: partnerB.id, on: '2026-10-01' } }), 'pindah tempat')
  if (state === 'training_round_open') ctx.roundId = (await makeRound({ registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })).id
  // The laporan before lunas (the upload records Kembali), then kasir's copy shows lunas and a gelombang is open, then Luluskan
  if (waitsForLunas) await ok(upload(staf, s.profileId), 'unggah laporan')
  // The laporan came in on 20 Oct, five days after the Kembali (written past the API, which stamps both with today)
  if (state === 'menunggu_lunas_early') {
    await ownerDb.execute(sql`update magang set ended_on = '2026-10-15', laporan_received_on = '2026-10-20', laporan_received_at = '2026-10-20T03:00:00Z' where student_profile_id = ${s.profileId}`)
    await ownerDb.execute(sql`update status_periods set started_on = '2026-10-15' where student_profile_id = ${s.profileId} and current`)
  }
  if (state === 'menunggu_lunas_paid' || state.startsWith('diluluskan') || state === 'siap_luluskan' || state === 'laporan_ta_gagal' || state === 'laporan_mk_gagal' || state === 'laporan_kurikulum_belum') {
    await ownerDb.execute(sql`update students set paid_amount = total_fee where id = ${s.studentId}`)
    ctx.roundId = (await makeRound({ registrationClosesOn: '2099-03-31', ceremonyAt: FUTURE })).id
  }
  // Nilai: passed (ready, and the Lulus states), passed while biaya kuliah still owes, or the ujian laporan magang failed
  if (state.startsWith('diluluskan') || state === 'siap_luluskan' || state === 'laporan_nilai_belum_lunas' || state === 'laporan_mk_gagal' || state === 'laporan_kurikulum_belum') await passBoth()
  if (state === 'laporan_kurikulum_belum') {
    await makePackage({ jurusan: 'FBS', level: 'd1', semester: 1, courseIds: [(await makeCourse('MK101')).id] })
    await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
  }
  // A mata kuliah of a semester already closed, its final 0
  // D3: nilai passed, then the tugas akhir in and, for _nilai, its penguji and nilai
  if (d3 && state !== 'd3_magang_belum_lulus') await passBoth()
  if (state === 'd3_tugas_akhir_in' || state === 'd3_tugas_akhir_nilai') await ok(uploadTugasAkhir(staf, s.profileId), 'unggah tugas akhir')
  if (state === 'd3_tugas_akhir_nilai') await ok(gradeExam(app, s.profileId, 'tugas_akhir'), 'nilai tugas akhir')
  if (state === 'laporan_mk_gagal') await tookCourse(s.profileId, { courseId: (await makeCourse('MK901')).id, termId: (await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })).id, score: 0 })
  if (state === 'laporan_ta_gagal') await ok(gradeExam(app, s.profileId, 'ujian_laporan', 0), 'nilai ujian laporan magang 0')
  if (state === 'menunggu_lunas_dosen_off') await ok(call(app, 'PATCH', `/api/users/${own.id}`, { cookie: await cookieFor(app, 'admin_sistem'), json: { isActive: false } }), 'nonaktifkan dosen')
  if (state.startsWith('diluluskan')) await ok(call(app, 'POST', '/api/magang/luluskan', { cookie: staf, json: { target: { ids: [s.profileId] } } }), 'luluskan')
  if (state === 'menunggu_lunas_after_cuti') {
    for (const json of [{ status: 'cuti', statusReason: 'Sakit' }, { status: 'in_house' }]) await ok(call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json }), 'cuti, lalu in house')
  }
  if (state === 'diluluskan_numbered') {
    await ownerDb.execute(sql`update app_settings set confirmed_at = now()`)
    await ok(call(app, 'GET', `/api/students/${s.profileId}/documents/transkrip?format=pdf`, { cookie: staf }), 'unduh transkrip')
  }
  if (state === 'diluluskan_paid') {
    const record = firstRow(await q(sql`select id from wisuda_records where student_profile_id = ${s.profileId}`))
    await ok(call(app, 'POST', '/api/graduation-candidates/actions', { cookie: staf, json: { action: 'tandai_bayar', ids: [record.id] } }), 'tandai bayar')
  }
  if (kelas) {
    Object.assign(ctx, { termId: kelas.term.id, kelasA: kelas.a.id, kelasB: kelas.b.id })
    const gen = (cohortId: string) => ok(call(app, 'POST', '/api/class-offerings/generate', { cookie: staf, json: { termId: kelas.term.id, cohorts: [{ cohortId, semester: 1 }] } }), 'buat kelas kuliah')
    if (state.startsWith('kelas_with_classes')) for (const k of [kelas.a, kelas.b]) await gen(k.id)
    // Kelas A's classes are made while the student is away, so they aren't put in
    if (state === 'kelas_away') await gen(kelas.a.id)
    if (state === 'kelas_cuti') {
      for (const k of [kelas.a, kelas.b]) await gen(k.id)
      await ok(call(app, 'PATCH', `/api/students/${s.profileId}`, { cookie: staf, json: { status: 'cuti', statusReason: 'Sakit' } }), 'cuti')
    }
    if (state.endsWith('_no_term')) await switchOffTerm(kelas.term.id)
    if (state === 'kelas_no_classes_passed') {
      const past = await makeTerm({ academicYear: 2026, kind: 'ganjil', closed: true })
      for (const c of await q(sql`select id from courses where code in ('MK101', 'MK102')`)) await tookCourse(s.profileId, { courseId: c.id as string, termId: past.id, score: 80, left: 'status' })
    }
  }
  // Upgraded the way staff do it: Lanjut program on the In house D1
  if (state.startsWith('naik')) ctx.newProfileId = (await (await ok(lanjut(staf, s.profileId), 'lanjut program')).json()).id
  const patchD2 = (json: object, step: string) => ok(call(app, 'PATCH', `/api/students/${ctx.newProfileId}`, { cookie: staf, json }), step)
  if (state === 'naik_d2_classes' || state === 'naik_d2_nilai') {
    // The D2 joins a kelas of its program and tahun masuk, then gets that kelas's classes
    const term = await makeTerm({ academicYear: 2027, kind: 'ganjil', isActive: true })
    const kelasD2 = await makeCohort({ jurusan: 'FBS', level: 'd2', intakeYear: 2027, label: 'A' })
    await makePackage({ jurusan: 'FBS', level: 'd2', semester: 1, courseIds: [(await makeCourse('MK201')).id] })
    await patchD2({ cohortId: kelasD2.id }, 'kelas D2')
    await ok(call(app, 'POST', '/api/class-offerings/generate', { cookie: staf, json: { termId: term.id, cohorts: [{ cohortId: kelasD2.id, semester: 1 }] } }), 'buat kelas kuliah D2')
  }
  if (state === 'naik_d2_nilai') await ownerDb.execute(sql`update enrollments set score_tugas = 80 where student_profile_id = ${ctx.newProfileId}`)
  if (state === 'naik_d2_ojt') await ok(call(app, 'POST', '/api/magang/start', { cookie: staf, json: { target: { ids: [ctx.newProfileId] }, ojtPartnerId: partnerB.id, supervisorId: own.id } }), 'mulai magang D2')
  if (state === 'naik_d2_cuti') await patchD2({ status: 'cuti', statusReason: 'Sakit' }, 'cuti D2')
  if (!state.startsWith('lulus') && !state.startsWith('round')) return ctx

  // Lulus the way it happens: a laporan uploaded for a Training student, the nilai ujian laporan magang passed, then Luluskan, into the open
  // gelombang (lulus_after_tutup: the laporan came after its Pendaftaran tutup, so waiting)
  const afterTutup = state === 'lulus_after_tutup'
  // A ceremony that has passed, for a gelombang that still takes today's laporan: the ceremony's day is on or after
  // Pendaftaran tutup (a rule), so both are today, the ceremony at the start of it. Read now, not when the file loads,
  // so a run crossing midnight WITA doesn't close Pendaftaran before Luluskan
  const today = witaDate(new Date())
  const round = await makeRound({ registrationClosesOn: afterTutup ? '2026-01-05' : state === 'round_future_ceremony' ? '2099-03-31' : today, ceremonyAt: state === 'round_future_ceremony' || afterTutup ? FUTURE : witaDayStart(today).toISOString() })
  ctx.roundId = round.id
  await ok(upload(staf, s.profileId), 'upload')
  await passBoth()
  await ok(call(app, 'POST', '/api/magang/luluskan', { cookie: staf, json: { target: { ids: [s.profileId] } } }), 'luluskan')
  ctx.candidateId = defined((await q(sql`select id from wisuda_records where student_profile_id = ${s.profileId}`))[0]).id as string
  const act = (action: string, extra: object = {}) => ok(call(app, 'POST', '/api/graduation-candidates/actions', { cookie: staf, json: { action, ids: [ctx.candidateId], ...extra } }), action)
  const tidakHadir = state.startsWith('lulus_tidak_hadir')
  const closedBelumLunas = state.startsWith('lulus_closed_belum_lunas')
  const closedHadir = state === 'lulus_closed_round' || state === 'lulus_closed_round_reopened'
  if (['lulus_terdaftar', 'lulus_batal_paid', 'lulus_menunggu_paid', 'round_future_ceremony', 'round_ready', 'lulus_belum_lunas', 'round_belum_lunas'].includes(state) || closedHadir || tidakHadir || closedBelumLunas) await act('tandai_bayar')
  // Kasir corrects the amounts after Lulus, which leaves biaya kuliah owing again
  if (state === 'lulus_belum_lunas' || state === 'round_belum_lunas' || state === 'lulus_kasir_unpaid' || closedBelumLunas) {
    fakeKasir.configured = true
    fakeKasir.accounts = [{ nim: base.nim, name: 'Test User', totalFee: 1000, paidAmount: 500 }]
    if (!(await syncKasir())) throw new Error('setting up "koreksi bayar": the kasir sync failed')
  }
  const waits = state === 'lulus_menunggu' || state === 'lulus_menunggu_paid' || state === 'lulus_batal_reopened' || state === 'lulus_tidak_ikut_typed'
  if (state === 'lulus_tidak_ikut' || state === 'round_with_tidak_ikut' || waits) await act('tidak_ikut', { reason: state === 'lulus_tidak_ikut_typed' ? 'biaya kuliah belum lunas' : 'Kerja' })
  if (state === 'lulus_batal' || state === 'lulus_batal_paid' || state === 'lulus_batal_closed') await act('batal', { reason: 'Salah unggah' })
  if (state === 'lulus_landbase') await ok(call(app, 'POST', '/api/students/alumni-status', { cookie: staf, json: { target: { ids: [s.profileId] }, alumniStatus: 'landbase', workplace: 'Hotel X', since: '2026-01-05' } }), 'alumni')
  // Catat kehadiran dan tutup: Hadir for closedHadir, everyone else as closing decides
  const tutup = (roundId: string, hadir: string[]) => ok(call(app, 'POST', `/api/graduation-rounds/${roundId}/close`, { cookie: staf, json: { hadir } }), 'tutup')
  if (closedHadir || waits || tidakHadir || closedBelumLunas || state === 'lulus_batal_closed') await tutup(round.id, closedHadir ? [ctx.candidateId] : [])
  // After closing: kasir shows lunas (Koreksi reads it fresh), the tick removed, Batal wisuda
  if (state === 'lulus_closed_belum_lunas_paid') fakeKasir.accounts = [{ nim: base.nim, name: 'Test User', totalFee: 1000, paidAmount: 1000 }]
  if (state === 'lulus_tidak_hadir_unpaid') await act('hapus_tanda_bayar')
  if (state === 'lulus_tidak_hadir_batal') await act('batal', { reason: 'Pindah kota' })
  const openNext = async () => (await (await ok(call(app, 'POST', '/api/graduation-rounds', { cookie: staf, json: { name: 'Gelombang Berikutnya', registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar', ceremonyAt: null, location: null } }), 'buka gelombang')).json()).id as string
  // A next gelombang opens (taking the waiting student in), and for later_closed its ceremony passes and it closes too;
  // ctx.roundId stays the first, whose attendance Koreksi corrects
  if (state === 'lulus_closed_round_reopened') await openNext()
  if (state === 'lulus_tidak_hadir_later_closed') {
    const next = await openNext()
    await ok(call(app, 'PATCH', `/api/graduation-rounds/${next}`, { cookie: staf, json: { registrationClosesOn: '2026-01-05', ceremonyAt: PAST } }), 'upacara lewat')
    await tutup(next, [])
  }
  // Batal while waiting, then a gelombang opened through the API, which takes in those waiting but not a Batal student
  if (state === 'lulus_batal_reopened') {
    await act('batal', { reason: 'Salah klik' })
    ctx.roundId = (await (await ok(call(app, 'POST', '/api/graduation-rounds', { cookie: staf, json: { name: 'Gelombang Baru', registrationClosesOn: '2099-03-31', paymentInstructions: 'Bayar', ceremonyAt: FUTURE, location: null } }), 'buka gelombang')).json()).id
  }
  if (state === 'lulus_continued') ctx.newProfileId = (await (await ok(lanjut(staf, s.profileId), 'lanjut program')).json()).id
  if (state === 'lulus_dosen_off') await ok(call(app, 'PATCH', `/api/users/${own.id}`, { cookie: await cookieFor(app, 'admin_sistem'), json: { isActive: false } }), 'nonaktifkan dosen')
  if (state === 'lulus_d2_studying') await makeStudent({ nim: base.nim, jurusan: 'FBS', level: 'd2', userId: s.userId })
  return ctx
}

async function run(a: Action, c: Ctx): Promise<Response> {
  const post = (path: string, json?: unknown) => call(app, 'POST', path, { cookie: c.staf, json })
  switch (a.do) {
    case 'status': {
      const reason = a.reason ? 'Alasan uji' : undefined
      const since = a.tomorrow ? witaDate(new Date(Date.now() + 86_400_000)) : a.since
      return a.via === 'bulk'
        ? post('/api/students/bulk-status', { target: { ids: [c.profileId] }, status: a.to, reason, since })
        : call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: c.staf, json: { status: a.to, statusReason: reason, statusSince: since } })
    }
    case 'mulai_magang': return post('/api/magang/start', { target: { ids: [c.profileId] }, ojtPartnerId: c.partnerB, supervisorId: defined((await q(sql`select id from users where name = 'Dosen Pembimbing'`))[0]).id, ...(a.since && { since: a.since }) })
    case 'kembali_magang': return post('/api/magang/return', { target: { ids: [c.profileId] }, ...(a.on ? { on: '2026-09-15' } : {}) })
    case 'pindah_tempat': return post('/api/magang/move', { target: { ids: [c.profileId] }, ojtPartnerId: c.partnerB, ...(a.on ? { on: '2026-08-01' } : {}) })
    case 'ganti_pembimbing': return post('/api/magang/supervisor', { target: { ids: [c.profileId] }, supervisorId: defined((await q(sql`select id from users where name = ${a.same ? 'Dosen Pembimbing' : 'Dosen Lain'}`))[0]).id })
    case 'pindah_by_dosen': return call(app, 'POST', '/api/magang/move', { cookie: c.dosenOwn, json: { target: { ids: [c.profileId] }, ojtPartnerId: c.partnerB } })
    case 'urungkan_magang': return post('/api/magang/undo', { ids: [c.profileId], step: a.step, ...(a.replacement && { supervisorId: defined((await q(sql`select id from users where name = 'Dosen Lain'`))[0]).id }) })
    case 'sejak': return call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: c.staf, json: { statusSince: '2026-08-20' } })
    case 'perbaiki_status': {
      const p = firstRow(await q(sql`select id from status_periods where student_profile_id = ${c.profileId} and current`))
      return call(app, 'PATCH', `/api/students/${c.profileId}/periods/${p.id as string}`, { cookie: c.staf, json: { startedOn: witaDate(new Date()) } })
    }
    case 'perbaiki_magang': {
      if (a.end) {
        const latest = firstRow(await q(sql`select id from magang where student_profile_id = ${c.profileId} order by created_at desc limit 1`))
        return call(app, 'PATCH', `/api/magang/${latest.id as string}`, { cookie: c.staf, json: { endedOn: a.end } })
      }
      const place = firstRow(await q(sql`select pl.id, pl.magang_id from magang_places pl join magang g on g.id = pl.magang_id where g.student_profile_id = ${c.profileId}
        order by g.created_at desc, ${a.first ? sql`pl.started_on asc nulls first` : sql`pl.started_on desc nulls last`} limit 1`))
      return a.supervisor
        ? call(app, 'PATCH', `/api/magang/${place.magang_id as string}`, { cookie: c.staf, json: { supervisorId: (await makeDosen({ name: 'Dosen Nonaktif', isActive: false })).id } })
        : call(app, 'PATCH', `/api/magang/places/${place.id as string}`, { cookie: c.staf, json: { partnerId: c.partnerB } })
    }
    case 'upload': return upload(c.staf, c.profileId, a.returnedOn)
    case 'luluskan': return post('/api/magang/luluskan', { target: { ids: [c.profileId] } })
    case 'nilai_by_dosen': return call(app, 'PATCH', '/api/me/nilai', { cookie: a.whose === 'own' ? c.dosenOwn : c.dosenOther, json: {
      studentProfileId: c.profileId, exam: 'ujian_laporan', scores: aspects(a.whose === 'own' ? 'pembimbing' : 'penguji_1', a.scores),
    } })
    case 'nilai': return call(app, 'PATCH', '/api/magang/nilai', { cookie: c.staf, json: {
      studentProfileId: c.profileId, exam: a.exam ?? 'ujian_laporan', role: a.role, ...(a.scores !== undefined && { scores: aspects(a.role, a.scores) }),
      ...(a.penguji && { dosenId: defined((await q(sql`select id from users where name = 'Dosen Lain'`))[0]).id }),
    } })
    case 'tugas_akhir':
      if (a.step === 'upload') return uploadTugasAkhir(c.staf, c.profileId)
      return post('/api/magang/tugas-akhir/undo', { studentProfileId: c.profileId })
    case 'urungkan_laporan': return post('/api/magang/laporan/undo', { studentProfileId: c.profileId, ...(a.replacement && { supervisorId: defined((await q(sql`select id from users where name = 'Dosen Lain'`))[0]).id }) })
    case 'urungkan_lulus': return post('/api/magang/lulus/undo', { ids: [c.profileId] })
    case 'wisuda': return post('/api/graduation-candidates/actions', { action: a.action, ids: [a.stale ? crypto.randomUUID() : c.candidateId], ...(a.action === 'tidak_ikut' || a.action === 'batal' ? { reason: 'Kerja' } : {}) })
    // The audit row the latest wisuda action on the student returned (closing and Koreksi kehadiran have no Urungkan)
    case 'urungkan_wisuda': {
      const log = firstRow(a.stale
        ? await q(sql`select id from audit_logs where action = 'student.lulus' and entity_id = ${c.profileId} order by id desc limit 1`)
        : await q(sql`select id from audit_logs where entity_type = 'wisuda_record' and entity_id = ${c.candidateId!}
          and action not in ('graduation.attendance_recorded', 'graduation.attendance_fixed') order by id desc limit 1`))
      return post('/api/graduation-candidates/undo', { auditIds: [String(log.id)] })
    }
    case 'tutup': return post(`/api/graduation-rounds/${c.roundId}/close`, { hadir: a.hadir ? [c.candidateId] : [] })
    case 'koreksi': return post(`/api/graduation-rounds/${c.roundId}/attendance-fix`, { id: a.stale ? crypto.randomUUID() : c.candidateId, hadir: a.hadir, reason: 'Koreksi uji' })
    case 'hapus_gelombang': return call(app, 'DELETE', `/api/graduation-rounds/${c.roundId}`, { cookie: c.staf })
    case 'buka_gelombang': return post('/api/graduation-rounds', { name: 'Gelombang Uji', registrationClosesOn: a.tutup === 'past' ? '2026-01-05' : '2099-03-31', paymentInstructions: 'Bayar', ceremonyAt: null, location: null })
    case 'ubah_gelombang': return call(app, 'PATCH', `/api/graduation-rounds/${c.roundId}`, { cookie: c.staf, json: a.change === 'tutup_later' ? { registrationClosesOn: '2099-03-31' } : a.change === 'ceremony_later' ? { ceremonyAt: FUTURE } : { ceremonyAt: '2026-01-01T02:00:00.000Z' } })
    case 'alumni': return post('/api/students/alumni-status', a.to ? { target: { ids: [c.profileId] }, alumniStatus: a.to, workplace: 'Hotel X', since: a.tomorrow ? witaDate(new Date(Date.now() + 86_400_000)) : '2026-01-05' } : { target: { ids: [c.profileId] }, alumniStatus: null, workplace: null, since: null })
    case 'lanjut_program': return lanjut(c.staf, c.profileId, a.level, a.jurusan)
    // The newer entry; a row whose state has none (a first entry) runs on its own entry, which is the 'no previous' case
    case 'batalkan_lanjut': return post(`/api/students/${c.newProfileId ?? c.profileId}/cancel-continue`)
    case 'ubah_program': return call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: c.staf, json: { level: 'd2' } })
    case 'pindah_kelas': return call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: c.staf, json: { cohortId: c.kelasB } })
    case 'buat_kelas_kuliah': return post('/api/class-offerings/generate', { termId: c.termId, cohorts: [{ cohortId: c.kelasA, semester: 1 }] })
  }
}

async function snap(c: Ctx): Promise<Snap> {
  const p = firstRow(await q(sql`select cp.status as study_status, cp.reason as status_reason, p.alumni_status, m.name as ojt, w.word as wisuda, w.fee_paid_at, w.round_id,
    (select count(*)::int from student_profiles o where o.student_id = p.student_id) as profiles,
    -- The kelas letter the rule table names: makeCohort's codes end with it (FBS1-26A)
    (select right(k.label, 1) from cohort_memberships m join cohorts k on k.id = m.cohort_id where m.student_profile_id = p.id and m.ended_at is null) as kelas,
    (select coalesce(string_agg(distinct right(k.label, 1), ',' order by right(k.label, 1)), '') from enrollments e join class_offerings o on o.id = e.offering_id join cohorts k on k.id = o.cohort_id where e.student_profile_id = p.id and e.left_at is null) as classes,
    (select coalesce(g.ended_as::text, 'ongoing') || ':' || (select t.name from magang_places pl join partners t on t.id = pl.partner_id where pl.magang_id = g.id order by pl.started_on desc nulls last limit 1)
      from magang g where g.student_profile_id = p.id order by g.created_at desc limit 1) as magang,
    (select u.name from users u where u.id = lm.supervisor_id) as dosen,
    (select count(*)::int from magang_places pl where pl.magang_id = (select g.id from magang g where g.student_profile_id = p.id order by g.created_at desc limit 1)) as places,
    (select case when ta.drive_id is null then 'none' else 'ada' end || '/' || ${examDoneSql('tugas_akhir', sql`ta.id`)} || '/' || coalesce((${examAverageSql('tugas_akhir', sql`ta.id`)})::float8::text, '-') from tugas_akhir ta where ta.student_profile_id = p.id) as tugas_akhir,
    lm.laporan_drive_id is not null as laporan,
    case when lm.magang_id is not null then ${examDoneSql('ujian_laporan', sql`lm.magang_id`)} || '/' || coalesce((${examAverageSql('ujian_laporan', sql`lm.magang_id`)})::float8::text, '-') end as nilai
    from student_profiles p join current_periods cp on cp.student_profile_id = p.id left join latest_magang lm on lm.student_profile_id = p.id left join partners m on m.id = lm.partner_id left join wisuda_status w on w.student_profile_id = p.id where p.id = ${c.profileId}`))
  return { study: p.study_status as string, reason: p.status_reason as string | null, alumni: p.alumni_status as string | null, ojt: p.ojt as string | null, wisuda: p.wisuda as string | null, fee: p.fee_paid_at !== null, inRound: p.round_id !== null, profiles: p.profiles as number, kelas: p.kelas as string | null, classes: p.classes as string, magang: p.magang as string | null, places: p.places as number, dosen: p.dosen as string | null, laporan: p.laporan as boolean, nilai: p.nilai as string | null, tugasAkhir: p.tugas_akhir as string | null }
}
const audits = async () => defined((await q(sql`select count(*)::int as n from audit_logs`))[0]).n as number

test.each(ROWS.map((r, i) => [`${i + 1}. ${r.situasi} | ${r.aksi} (${r.oleh})`, r] as [string, Row]))('%s', async (_, row) => {
  const c = await build(row.state)
  const before = await snap(c)
  const audited = await audits()
  const res = await run(row.action, c)
  const answer = `${res.status} ${await res.clone().text()}`
  expect(res.status, answer).toBeLessThan(500)
  const after = await snap(c)
  if (row.allowed) {
    expect(after, answer).toMatchObject(row.to ?? {})
    expect(await audits(), `audited: ${answer}`).toBeGreaterThan(audited)
  } else {
    expect(after, `unchanged: ${answer}`).toEqual(before)
    expect(await audits(), `not audited: ${answer}`).toBe(audited)
    // Refused for the reason the row gives, not for some other one (a 403 or a 422 would also leave nothing changed)
    // A skip carries its reason, an error its code and which list of NIMs it fills: both say why
    const body = (await res.json()) as { skipped?: { reason?: string }[]; error?: { code?: string; details?: Record<string, unknown> } }
    const filled = Object.entries(body.error?.details ?? {}).find(([, v]) => Array.isArray(v) && v.length)?.[0]
    const why = res.status === 200 ? ['skipped', body.skipped?.[0]?.reason].filter(Boolean).join(':') : [body.error?.code, filled].filter(Boolean).join(':')
    expect(why, answer).toBe(row.answer)
  }
  // Whatever the row did or refused, every rule in src/db/invariants.ts holds, the fixture's gelombang included
  expect((await checkData(ownerDb)).filter((r) => r.status === 'broken').map((r) => r.name), answer).toEqual([])
})
