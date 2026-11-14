import { eq } from 'drizzle-orm'
import { expect, test } from 'vitest'
import { createApp } from '../src/app.ts'
import { db } from '../src/db/client.ts'
import { auditLogs } from '../src/modules/audit/schema.ts'
import { cohortMemberships, studentProfiles } from '../src/modules/students/schema.ts'
import { witaDate } from '../src/lib/time.ts'
import type { Role } from '../src/types.ts'
import { call, cookieFor, jurusanId, makeCohort, makeStudent } from './helpers.ts'

const app = createApp()

const lanjut = async (id: string, over: object = {}, role: Role = 'staf_akademik') =>
  call(app, 'POST', `/api/students/${id}/continue`, { cookie: await cookieFor(app, role), json: { level: 'd2', jurusanId: await jurusanId('FBS'), intakeYear: 2027, ...over } })
const graduate = (over: object = {}) => makeStudent({ nim: '25FBS1001', name: 'Ayu Lestari', jurusan: 'FBS', level: 'd1', gender: 'p', status: 'lulus', intakeYear: 2025, ...over })

test('Lanjut program gives a Lulus student a new record for the next program, under the same account and NIM', async () => {
  const d1 = await graduate()
  await db.update(studentProfiles).set({ nik: '5171014501070001' }).where(eq(studentProfiles.id, d1.profileId))
  const { id: cohortId } = await makeCohort({ level: 'd2', intakeYear: 2027 })
  const res = await lanjut(d1.profileId, { angkatan: 27, cohortId })
  expect(res.status).toBe(201)
  const d2 = await res.json()
  expect(d2).toMatchObject({
    userId: d1.userId, nim: '25FBS1001', nik: '5171014501070001', name: 'Ayu Lestari', gender: 'p', level: 'd2', intakeYear: 2027, angkatan: 27,
    status: 'in_house', statusSince: witaDate(new Date()), statusReason: null, totalFee: null, paidAmount: null, cohort: { id: cohortId }, ojtPartner: null, supervisor: null, alumni: null, graduation: null,
  })
  expect(d2.id).not.toBe(d1.profileId)
  expect(await db.select().from(cohortMemberships).where(eq(cohortMemberships.studentProfileId, d2.id))).toHaveLength(1)
  // The finished program stays as it was
  expect((await db.select().from(studentProfiles).where(eq(studentProfiles.id, d1.profileId)))[0]).toMatchObject({ status: 'lulus', level: 'd1', nim: '25FBS1001' })
  const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'student.continued'))
  expect([log.entityId, log.before]).toEqual([d2.id, { profileId: d1.profileId, level: 'd1', jurusanId: await jurusanId('FBS') }])
  expect(log.after).toMatchObject({ nim: '25FBS1001', level: 'd2', intakeYear: 2027, angkatan: 27, cohortId })
  // One person, one login: the NIM still signs them in
  expect((await call(app, 'POST', '/api/auth/login', { json: { identifier: '25FBS1001', password: d1.password } })).status).toBe(200)
  // Both records show in the list under the one NIM
  const list = await (await call(app, 'GET', '/api/students?search=25FBS1001', { cookie: await cookieFor(app) })).json()
  expect(list.items.map((s: { level: string; status: string }) => [s.level, s.status]).sort()).toEqual([['d1', 'lulus'], ['d2', 'in_house']])
})

test('Lanjut program is for a Lulus student with nothing else under way, into a different program', async () => {
  const d1 = await graduate()
  const refused = async (res: Response, status: number, code: string) => expect([res.status, (await res.json()).error.code]).toEqual([status, code])
  await refused(await lanjut(d1.profileId, { level: 'd1' }), 400, 'SAME_PROGRAM')
  await refused(await lanjut(d1.profileId, { jurusanId: crypto.randomUUID() }), 404, 'JURUSAN_NOT_FOUND')
  const { id: other } = await makeCohort({ level: 'd2', intakeYear: 2026 })
  await refused(await lanjut(d1.profileId, { cohortId: other }), 400, 'COHORT_MISMATCH')
  await refused(await lanjut(crypto.randomUUID()), 404, 'STUDENT_NOT_FOUND')
  expect((await lanjut(d1.profileId, { level: 's2' })).status).toBe(422)
  for (const role of ['pimpinan', 'admin_sistem', 'dosen'] as const) expect((await lanjut(d1.profileId, {}, role)).status).toBe(403)

  for (const [i, status] of (['in_house', 'training', 'cuti', 'keluar'] as const).entries()) {
    const s = await makeStudent({ nim: `26FBS900${i}`, jurusan: 'FBS', level: 'd1', status })
    await refused(await lanjut(s.profileId), 409, 'NOT_LULUS')
  }
  // The same jurusan at another program, or the same program in another jurusan, both count as different
  expect((await lanjut(d1.profileId, { level: 'd1', jurusanId: await jurusanId('HK') })).status).toBe(201)
  await refused(await lanjut(d1.profileId), 409, 'ANOTHER_PROFILE_ACTIVE')
  expect(await db.select().from(studentProfiles).where(eq(studentProfiles.userId, d1.userId))).toHaveLength(2)
})

test('one NIM, one person: another student cannot take it, by the form or in the database', async () => {
  const d1 = await graduate()
  const cookie = await cookieFor(app)
  const res = await call(app, 'POST', '/api/students', { cookie, json: { nim: '25fbs1001', name: 'Orang Lain', gender: 'l', intakeYear: 2026, level: 'd1', jurusanId: await jurusanId('FBS') } })
  expect([res.status, (await res.json()).error.code]).toEqual([409, 'NIM_TAKEN'])
  await expect(makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2' })).rejects.toMatchObject({ cause: { constraint_name: 'student_profiles_nim_one_person' } })

  // Changing a NIM: free, or the person's own from another program, but never someone else's
  const d2 = await (await lanjut(d1.profileId)).json()
  const else1 = await makeStudent({ nim: '26FBS2002', jurusan: 'FBS', level: 'd1' })
  const patch = (id: string, nim: string) => call(app, 'PATCH', `/api/students/${id}`, { cookie, json: { nim } })
  expect((await (await patch(else1.profileId, '25FBS1001')).json()).error.code).toBe('NIM_TAKEN')
  expect((await (await patch(d2.id, '26FBS2002')).json()).error.code).toBe('NIM_TAKEN')
  expect((await (await patch(d2.id, '27FBS2001')).json()).nim).toBe('27FBS2001')
  expect((await (await patch(d2.id, '25FBS1001')).json()).nim).toBe('25FBS1001')
})

test('Lanjut program looks at every record of the person, not only the one clicked', async () => {
  const d1 = await graduate()
  await makeStudent({ nim: '25FBS1001', jurusan: 'FBS', level: 'd2', userId: d1.userId, status: 'lulus' })
  const hk = await makeStudent({ nim: '25FBS1001', jurusan: 'HK', level: 'd1', userId: d1.userId, status: 'keluar' })
  const res = await lanjut(d1.profileId) // D2 FBS, which the person already finished
  expect([res.status, (await res.json()).error.code]).toEqual([400, 'SAME_PROGRAM'])
  // A program they left may be taken again
  expect((await lanjut(d1.profileId, { level: 'd1', jurusanId: await jurusanId('HK') })).status).toBe(201)
  expect(await db.select().from(studentProfiles).where(eq(studentProfiles.userId, d1.userId))).toHaveLength(4)
  expect((await db.select().from(studentProfiles).where(eq(studentProfiles.id, hk.profileId)))[0].status).toBe('keluar')
})

test('one record per program for a person, unless they left it, also when a Keluar record comes back', async () => {
  const d1 = await graduate()
  const cookie = await cookieFor(app)
  const p2 = (await (await lanjut(d1.profileId)).json()).id as string
  await db.update(studentProfiles).set({ status: 'keluar', statusReason: 'Pindah' }).where(eq(studentProfiles.id, p2))
  // Lanjut program into D2 FBS again is allowed: the first D2 FBS record was left
  const p3 = (await (await lanjut(d1.profileId)).json()).id as string
  await db.update(studentProfiles).set({ status: 'lulus', statusSince: '2028-01-01' }).where(eq(studentProfiles.id, p3))
  // Bringing the left one back would give the person two D2 FBS records, by the form or in bulk
  const form = await call(app, 'PATCH', `/api/students/${p2}`, { cookie, json: { status: 'in_house' } })
  expect([form.status, (await form.json()).error.code]).toEqual([400, 'SAME_PROGRAM'])
  const bulk = await call(app, 'POST', '/api/students/bulk-status', { cookie, json: { target: { ids: [p2] }, status: 'in_house' } })
  // The bulk dialog names who, as for its other refusals
  expect([bulk.status, (await bulk.json()).error]).toEqual([400, expect.objectContaining({ code: 'SAME_PROGRAM', details: { nims: ['25FBS1001'] } })])
  // The database holds the rule too
  await expect(db.update(studentProfiles).set({ status: 'in_house', statusReason: null }).where(eq(studentProfiles.id, p2))).rejects.toMatchObject({ cause: { code: '23505', constraint_name: 'student_profiles_one_per_program' } })
})
