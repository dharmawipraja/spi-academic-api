// Two requests at the same instant, a few times over. Each pair once broke a rule or could deadlock; the rule is checked
// in the database afterwards. For a longer shake before a release: RACE_N=30 pnpm vitest run test/races.test.ts
import { expect, test } from 'vitest'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app.ts'
import { call, cookieFor, createUser, loginAs, makeDosen, makePartner, makeStudent, ownerDb } from './helpers.ts'
import { makeCandidate, makeRound } from './graduation-helpers.ts'

const app = createApp()
const N = Number(process.env.RACE_N ?? 4)
const count = async (s: ReturnType<typeof sql>) => [...(await ownerDb.execute(s))].length
const underInactiveDosen = sql`select p.nim from student_profiles p where p.study_status = 'training' and not exists (
  select 1 from users u join user_roles r on r.user_id = u.id and r.role = 'dosen' where u.id = p.supervisor_id and u.is_active)`

test(`magang never starts under a dosen who is switched off or loses the role at that moment (x${N})`, async () => {
  const staff = await cookieFor(app)
  const admin = await loginAs(app, await createUser({ roles: ['admin_sistem'] }))
  const hotel = await makePartner()
  for (let i = 0; i < N; i++) {
    const off = await makeDosen({ name: `Dosen A${i}` })
    const a = await makeStudent({ nim: `26FBS10${i}1`, jurusan: 'FBS', level: 'd1', ojtPartnerId: hotel.id, supervisorId: off.id })
    const one = await Promise.all([
      call(app, 'PATCH', `/api/students/${a.profileId}`, { cookie: staff, json: { status: 'training' } }),
      call(app, 'PATCH', `/api/users/${off.id}`, { cookie: admin, json: { isActive: false } }),
    ])
    // Mulai magang for several students, while the dosen role is taken away
    const demoted = await makeDosen({ name: `Dosen B${i}` })
    const b = await makeStudent({ nim: `26FBS10${i}2`, jurusan: 'FBS', level: 'd1' })
    const two = await Promise.all([
      call(app, 'POST', '/api/students/bulk-placement', { cookie: staff, json: { target: { ids: [b.profileId] }, ojtPartnerId: hotel.id, supervisorId: demoted.id, startTraining: true } }),
      call(app, 'PUT', `/api/users/${demoted.id}/roles`, { cookie: admin, json: { roles: ['pimpinan'] } }),
    ])
    for (const r of [...one, ...two]) expect(r.status, await r.clone().text()).toBeLessThan(500)
    // Exactly one of each pair wins
    expect(one.map((r) => r.status).filter((c) => c === 200)).toHaveLength(1)
  }
  expect(await count(underInactiveDosen)).toBe(0)
})

test(`Tutup gelombang and a wisuda action on the same students never deadlock (x${N})`, async () => {
  const one = await cookieFor(app)
  const two = await cookieFor(app)
  for (let i = 0; i < N; i++) {
    const round = await makeRound({ name: `G${i}`, paymentDeadline: '2099-03-31', ceremonyAt: '2026-01-10T02:00:00.000Z' })
    const ids: string[] = []
    for (let n = 0; n < 12; n++) {
      const s = await makeStudent({ nim: `24FBS${i}${String(n).padStart(3, '0')}`, jurusan: 'FBS', level: 'd1' })
      ids.push((await makeCandidate({ profileId: s.profileId, roundId: round.id, status: 'wisuda' })).id)
    }
    const [close, act] = await Promise.all([
      call(app, 'POST', `/api/graduation-rounds/${round.id}/close`, { cookie: one }),
      call(app, 'POST', '/api/graduation-candidates/actions', { cookie: two, json: { action: 'tidak_ikut', ids: [...ids].reverse(), reason: 'Sakit' } }),
    ])
    expect(close.status, await close.clone().text()).toBe(200)
    expect(act.status, await act.clone().text()).toBe(200)
    // Whichever went first, the round is closed and nobody is left half-way
    expect(await count(sql`select 1 from graduation_candidates c join graduation_rounds r on r.id = c.round_id where r.id = ${round.id} and c.status <> 'sudah_diwisuda'`)).toBe(0)
  }
  expect(await count(sql`select 1 from graduation_results g join student_profiles p on p.id = g.student_profile_id where p.alumni_status is null`)).toBe(0)
})
