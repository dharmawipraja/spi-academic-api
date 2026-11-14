// Runs test/transition-table.ts: each row on a fresh database, starting from its situation built the way staff would
// reach it (the API where the flow has a step for it), then one action. A refused action leaves the student exactly as
// they were and writes no audit row; an allowed one ends as the row says and is audited.
import { sql } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { call, cookieFor, jurusanId, loginAs, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'
import { makeRound } from './graduation-helpers.ts'
import { ROWS } from './transition-table.ts'
import type { Action, Row, Snap, State } from './transition-table.ts'

const app = createApp()
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
const PAST = '2026-01-10T02:00:00.000Z'
const FUTURE = '2099-06-12T01:00:00.000Z'
const q = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))] as Record<string, unknown>[]

type Ctx = { staf: string; profileId: string; userId: string; candidateId?: string; roundId?: string; partnerB: string; dosenOwn: string; dosenOther: string }

async function ok(res: Response | Promise<Response>, step: string): Promise<Response> {
  const r = await res
  if (r.status >= 300) throw new Error(`setting up "${step}" answered ${r.status}: ${await r.text()}`)
  return r
}

const upload = (staf: string, profileId: string) => {
  const body = new FormData()
  body.set('studentProfileId', profileId)
  body.set('file', new File([PDF], 'laporan.pdf'))
  return app.request('/api/graduation-candidates', { method: 'POST', headers: { Origin: 'http://localhost:5173', Cookie: staf }, body })
}

async function build(state: State): Promise<Ctx> {
  const staf = await cookieFor(app)
  const partnerA = await makePartner('Hotel A')
  const partnerB = await makePartner('Hotel B')
  const own = await makeDosen({ name: 'Dosen Pembimbing' })
  const other = await makeDosen({ name: 'Dosen Lain' })
  const placed = { ojtPartnerId: partnerA.id, supervisorId: own.id }
  const base = { nim: '25FBS1001', jurusan: 'FBS', level: 'd1' as const, totalFee: 1000 }
  const studying = state.startsWith('lulus') || state.startsWith('round') || state.startsWith('training')
  const s = await makeStudent({
    ...base,
    ...(state === 'in_house_placed' || studying ? placed : {}),
    ...(studying ? { status: 'training' as const } : state === 'cuti' || state === 'keluar' ? { status: state } : {}),
    ...(state === 'training_unpaid' ? { outstandingBalance: 500 } : {}),
  })
  if (state === 'cuti' || state === 'keluar') await ownerDb.execute(sql`update student_profiles set status_reason = 'Alasan awal' where id = ${s.profileId}`)
  const ctx: Ctx = { staf, profileId: s.profileId, userId: s.userId, partnerB: partnerB.id, dosenOwn: await loginAs(app, own), dosenOther: await loginAs(app, other) }
  if (state === 'training_round_open') ctx.roundId = (await makeRound({ paymentDeadline: '2099-03-31', ceremonyAt: FUTURE })).id
  if (!state.startsWith('lulus') && !state.startsWith('round')) return ctx

  // Lulus the way it happens: a laporan uploaded for a Training student, into the open gelombang
  const round = await makeRound({ paymentDeadline: '2099-03-31', ceremonyAt: state === 'round_future_ceremony' ? FUTURE : PAST })
  ctx.roundId = round.id
  ctx.candidateId = (await (await ok(upload(staf, s.profileId), 'upload')).json()).id
  const act = (action: string, extra: object = {}) => ok(call(app, 'POST', '/api/graduation-candidates/actions', { cookie: staf, json: { action, ids: [ctx.candidateId], ...extra } }), action)
  if (['lulus_bisa_paid', 'lulus_wisuda', 'round_future_ceremony', 'round_ready', 'lulus_closed_round'].includes(state)) await act('tandai_bayar')
  if (['lulus_wisuda', 'round_future_ceremony', 'round_ready', 'lulus_closed_round'].includes(state)) await act('tetapkan_wisuda')
  if (state === 'lulus_tidak_ikut' || state === 'round_with_tidak_ikut') await act('tidak_ikut', { reason: 'Kerja' })
  if (state === 'lulus_keluar_wisuda') await ok(call(app, 'POST', `/api/graduation-candidates/${ctx.candidateId}/remove`, { cookie: staf, json: { reason: 'Salah unggah' } }), 'keluarkan')
  if (state === 'lulus_landbase') await ok(call(app, 'POST', '/api/students/alumni-status', { cookie: staf, json: { target: { ids: [s.profileId] }, alumniStatus: 'landbase', workplace: 'Hotel X', since: '2027-01-05' } }), 'alumni')
  if (state === 'lulus_closed_round') await ok(call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie: staf }), 'tutup')
  return ctx
}

async function run(a: Action, c: Ctx): Promise<Response> {
  const post = (path: string, json?: unknown, cookie = c.staf) => call(app, 'POST', path, { cookie, json })
  switch (a.do) {
    case 'status': {
      const reason = a.reason ? 'Alasan uji' : undefined
      return a.via === 'bulk'
        ? post('/api/students/bulk-status', { target: { ids: [c.profileId] }, status: a.to, reason })
        : call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: c.staf, json: { status: a.to, statusReason: reason } })
    }
    case 'mulai_magang': return post('/api/students/bulk-placement', { target: { ids: [c.profileId] }, ojtPartnerId: c.partnerB, supervisorId: (await q(sql`select id from users where name = 'Dosen Pembimbing'`))[0].id, startTraining: true })
    case 'upload': return upload(c.staf, c.profileId)
    case 'batalkan_lulus': return post('/api/graduation-candidates/cancel-lulus', { studentProfileId: c.profileId })
    case 'wisuda': return post('/api/graduation-candidates/actions', { action: a.action, ids: [c.candidateId], ...(a.action === 'tidak_ikut' ? { reason: 'Kerja' } : {}) })
    case 'keluarkan': return post(`/api/graduation-candidates/${c.candidateId}/remove`, { reason: 'Salah unggah' })
    case 'batal_keluar_wisuda': return post('/api/graduation-candidates/cancel-removal', { studentProfileId: c.profileId })
    case 'tutup': return post(`/api/graduation-rounds/${c.roundId}/close`)
    case 'alumni': return post('/api/students/alumni-status', a.to ? { target: { ids: [c.profileId] }, alumniStatus: a.to, workplace: 'Hotel X', since: '2027-01-05' } : { target: { ids: [c.profileId] }, alumniStatus: null, workplace: null, since: null })
    case 'lanjut_program': return post(`/api/students/${c.profileId}/continue`, { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2027 })
    case 'ubah_program': return call(app, 'PATCH', `/api/students/${c.profileId}`, { cookie: c.staf, json: { level: 'd2' } })
    case 'ojt_by_dosen': return post('/api/me/supervised-students/bulk-placement', { ids: [c.profileId], ojtPartnerId: c.partnerB }, a.whose === 'own' ? c.dosenOwn : c.dosenOther)
  }
}

async function snap(c: Ctx): Promise<Snap> {
  const [p] = await q(sql`select p.study_status, p.status_reason, p.alumni_status, m.name as ojt, c.status as wisuda, c.fee_paid_at, c.round_id,
    (select count(*)::int from student_profiles o where o.user_id = p.user_id) as profiles
    from student_profiles p left join partners m on m.id = p.ojt_partner_id left join graduation_candidates c on c.student_profile_id = p.id where p.id = ${c.profileId}`)
  return { study: p.study_status as string, reason: p.status_reason as string | null, alumni: p.alumni_status as string | null, ojt: p.ojt as string | null, wisuda: p.wisuda as string | null, fee: p.fee_paid_at !== null, inRound: p.round_id !== null, profiles: p.profiles as number }
}
const audits = async () => (await q(sql`select count(*)::int as n from audit_logs`))[0].n as number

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
  }
})
